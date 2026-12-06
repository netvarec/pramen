// Identity resolution at the edge. The Worker verifies a signed token and
// forwards a trusted identity to the DO; the DO never re-derives it, and the
// client-supplied X-Pramen-Identity header is stripped unless a token verified
// (see src/index.ts), so a validly-signed JWT is the only path to an identity.
//
// Verification is pluggable via VerifyStrategy: HmacStrategy (HS256, shared secret
// in env.AUTH_SECRET) for dev/symmetric setups, JwksStrategy (RS256 against a remote
// JWKS, with key caching) for real identity providers. The header parse, exp/nbf
// checks, and claim->Identity mapping are shared; only signature verification
// differs. Claims map to Identity: `sub` -> userId, `roles`/`role` -> roles, other
// non-standard claims pass through.

import type { Identity } from "./sdk/acl";
import type { JsonObject } from "./sdk/infer";

// `iat` and `jti` ride the identity like `exp`: the not-before revocation
// (`setSessionNotBefore`) compares `iat`, and per-session revocation (`revokeSessionToken`)
// looks up `jti`, per request and per socket frame. Declared here by augmentation so the
// Identity type in sdk/acl.ts names them without this file owning that one.
declare module "./sdk/acl" {
  interface Identity {
    /** The verified token's `iat` (epoch seconds), when present. */
    iat?: number;
    /** The verified token's `jti` (its unique id), when present: what `signOut` revokes. */
    jti?: string;
  }
}

const STANDARD_CLAIMS = new Set(["exp", "iat", "nbf", "iss", "aud", "jti", "sub", "role", "roles", "userId"]);

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlToString(s: string): string {
  return new TextDecoder().decode(b64urlToBytes(s));
}

interface JwtHeader {
  alg?: string;
  kid?: string;
}

/** Verifies a JWT and returns its claims, or null if invalid. Implementations
 * differ only in how they verify the signature. */
export interface VerifyStrategy {
  verify(token: string): Promise<JsonObject | null>;
}

/** Verify a signature over `${header}.${payload}` for the parsed header. */
type SignatureVerifier = (signingInput: string, signature: Uint8Array, header: JwtHeader) => Promise<boolean>;

/** Claim validation layered on top of signature + exp/nbf. Shared by every strategy (they
 * all run verifyJwt). Opt-in at THIS level, because a strategy is also used to verify
 * tokens that are not request sessions (OIDC ID tokens, which pass their own aud/iss).
 * The Worker is stricter: with `JWKS_URL` it refuses to serve unless both `AUTH_AUDIENCE`
 * and `AUTH_ISSUER` are set (see `misconfiguration` in worker.ts), since a key set alone
 * does not bind a token to this service. */
export interface VerifyOptions {
  /** Reject a token that has no numeric `exp` (RFC 7519 leaves exp optional; a strict
   * deployment can require it so no non-expiring token is ever accepted). */
  requireExp?: boolean;
  /** Required audience. `payload.aud` (string or string[]) must contain at least one of
   * these; a missing `aud` is rejected. Unset ⇒ `aud` not checked. */
  audience?: string | string[];
  /** Required issuer. `payload.iss` must equal this exactly. Unset ⇒ `iss` not checked. */
  issuer?: string;
  /** Skip the `exp`/`nbf` time checks (signature, `aud` and `iss` still apply). Only for
   * verifying a token as EVIDENCE of a past sign-in, never for authenticating a request:
   * OIDC logout passes a long-expired ID token as `id_token_hint`. Ignores `requireExp`. */
  ignoreExpiry?: boolean;
}

/** Does the token's `aud` claim satisfy the required audience? Token aud may be a
 * string or an array; a match is any overlap with the expected audience(s). */
function audienceMatches(aud: unknown, expected: string | string[]): boolean {
  const claim = Array.isArray(aud) ? aud.filter((a): a is string => typeof a === "string") : typeof aud === "string" ? [aud] : [];
  const want = Array.isArray(expected) ? expected : [expected];
  return want.some((w) => claim.includes(w));
}

// Shared JWT pipeline: parse, verify the signature via the supplied function, then
// validate exp/nbf and the opt-in exp-required/aud/iss claims. Any malformed part or a
// verification throw -> null (reject).
async function verifyJwt(
  token: string,
  verifySignature: SignatureVerifier,
  opts: VerifyOptions = {},
): Promise<JsonObject | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts;

  let header: JwtHeader;
  try {
    header = JSON.parse(b64urlToString(h!));
  } catch {
    return null;
  }

  let valid: boolean;
  try {
    valid = await verifySignature(`${h}.${p}`, b64urlToBytes(sig!), header);
  } catch {
    return null;
  }
  if (!valid) return null;

  let payload: JsonObject;
  try {
    payload = JSON.parse(b64urlToString(p!));
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  const hasExp = typeof payload.exp === "number";
  if (!opts.ignoreExpiry) {
    if (opts.requireExp && !hasExp) return null;
    if (hasExp && now >= (payload.exp as number)) return null;
    if (typeof payload.nbf === "number" && now < payload.nbf) return null;
  }
  if (opts.audience !== undefined && !audienceMatches(payload.aud, opts.audience)) return null;
  if (opts.issuer !== undefined && payload.iss !== opts.issuer) return null;
  return payload;
}

/** HS256 via a shared secret. The dev/default strategy. */
export class HmacStrategy implements VerifyStrategy {
  constructor(
    private readonly secret: string,
    private readonly opts: VerifyOptions = {},
  ) {}

  verify(token: string): Promise<JsonObject | null> {
    return verifyJwt(
      token,
      async (input, signature, header) => {
        if (header.alg !== "HS256" || !this.secret) return false;
        const key = await crypto.subtle.importKey(
          "raw",
          new TextEncoder().encode(this.secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["verify"],
        );
        return crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(input));
      },
      this.opts,
    );
  }
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

const SINGLE_KEY = "\0single";

/** How long a JWKS fetch another caller started may stay unsettled before a waiter stops
 * trusting it and fetches the keys itself. See `JwksStrategy.refresh`. */
export const JWKS_FETCH_STALE_MS = 10_000;

interface KeyFetch {
  promise: Promise<void>;
  startedAt: number;
}

/** Resolves true when `p` settles within `ms`, false when the timer fires first. The timer is
 * created by the CALLER, so it lives in the caller's invocation, not the one that started `p`. */
function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms));
  });
  return Promise.race([p.then(() => true, () => true), expired]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** RS256 verified against a remote JWKS. Public keys are fetched once and cached
 * (TTL); a token with an unknown `kid` triggers one forced refetch to pick up key
 * rotation. Stale keys are kept if a refetch fails.
 *
 * One instance is shared by every request in the isolate (`strategyFor`, the OIDC verifier),
 * and so is its in-flight key fetch. That is the per-isolate I/O memo of #51: a fetch belongs to
 * the invocation that started it, and if that invocation is canceled (its client disconnects)
 * the fetch NEVER SETTLES. A waiter therefore waits for someone else's fetch only up to
 * `fetchStaleMs` from its start, on its own timer, then fetches the keys itself. A wedged fetch
 * costs later requests at most that long, never the isolate's lifetime. */
export class JwksStrategy implements VerifyStrategy {
  private keys = new Map<string, CryptoKey>();
  private fetchedAt = 0;
  /** Start time of the fetch whose keys are installed, so a slow older fetch that settles late
   * cannot overwrite the keys of a newer one. */
  private keysFrom = 0;
  private inflight: KeyFetch | null = null;

  constructor(
    readonly url: string,
    private readonly ttlMs = 600_000,
    private readonly opts: VerifyOptions = {},
    private readonly fetchStaleMs = JWKS_FETCH_STALE_MS,
  ) {}

  verify(token: string): Promise<JsonObject | null> {
    return verifyJwt(
      token,
      async (input, signature, header) => {
        if (header.alg !== "RS256") return false;
        const key = await this.keyFor(header.kid);
        if (!key) return false;
        return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, new TextEncoder().encode(input));
      },
      this.opts,
    );
  }

  private lookup(kid?: string): CryptoKey | null {
    if (kid) return this.keys.get(kid) ?? null;
    if (this.keys.size === 1) return [...this.keys.values()][0]!; // no kid + single key
    return this.keys.get(SINGLE_KEY) ?? null;
  }

  private async keyFor(kid?: string): Promise<CryptoKey | null> {
    await this.refresh(false);
    let key = this.lookup(kid);
    if (!key) {
      await this.refresh(true); // unknown kid -> force a refetch (key rotation)
      key = this.lookup(kid);
    }
    return key;
  }

  private async refresh(force: boolean): Promise<void> {
    if (!force && this.keys.size > 0 && Date.now() - this.fetchedAt < this.ttlMs) return;
    for (;;) {
      const live = this.inflight;
      if (!live) break;
      const age = Date.now() - live.startedAt;
      if (age >= this.fetchStaleMs) break; // orphaned: fetch ourselves
      if (await settlesWithin(live.promise, this.fetchStaleMs - age)) return;
      // Still unsettled at the stale mark. Join a fresh replacement if another waiter already
      // started one, else start our own (the loop sees `live` stale and breaks).
    }
    // The STARTER awaits its own fetch outright: it runs in this invocation, so if this await
    // is alive, so is the fetch.
    const startedAt = Date.now();
    const record: KeyFetch = { promise: this.fetchKeys(startedAt), startedAt };
    this.inflight = record;
    try {
      await record.promise;
    } finally {
      // Only clear our own record: a replacement started while we hung must survive us.
      if (this.inflight === record) this.inflight = null;
    }
  }

  private async fetchKeys(startedAt: number): Promise<void> {
    try {
      // Capped like a waiter's patience, so a live request whose own fetch hangs (an endpoint
      // that never answers) gives up too instead of waiting for the platform's limit.
      const res = await fetch(this.url, { signal: AbortSignal.timeout(this.fetchStaleMs) });
      if (!res.ok) return; // keep stale keys
      const body = (await res.json()) as { keys?: Jwk[] };
      const next = new Map<string, CryptoKey>();
      for (const jwk of body.keys ?? []) {
        if (jwk.kty !== "RSA") continue;
        const key = await crypto.subtle.importKey(
          "jwk",
          jwk,
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        next.set(jwk.kid ?? SINGLE_KEY, key);
      }
      if (next.size > 0 && startedAt >= this.keysFrom) {
        this.keys = next;
        this.keysFrom = startedAt;
        this.fetchedAt = Date.now();
      }
    } catch {
      // network error -> keep whatever keys we have
    }
  }
}

/** Roles with this prefix are SYSTEM roles: they may only ever be presented by
 * `callPrivileged` from inside the Worker, and are stripped from every verified token.
 *
 * They exist because a handler sometimes has to be reachable by the server and by nobody
 * else: `@pramen/auth`'s OIDC user upsert, `@pramen/analytics`'s event ingest. The obvious
 * `auth: []` does not express that (it is satisfied by no one at all, `callPrivileged`
 * included), so such a handler names a private role instead and the privileged caller
 * presents it.
 *
 * That only holds if the role cannot arrive from OUTSIDE, and without this filter it could:
 * `toIdentity` copies the `roles` claim verbatim, and on the verify-only (BYO-IdP) path that
 * claim is written entirely by an external IdP: a directory group named `__oidc_system`
 * would have been enough. The same reaches a pramen session through OIDC `mapRoles`, which
 * passes the provider's claim straight into the minted token. Stripping at VERIFICATION is
 * what makes the invariant true for every consumer at once, including future ones: after
 * this, the only way to hold a system role is to be the Worker. */
export const SYSTEM_ROLE_PREFIX = "__";

/** Whether a role name is reserved for privileged, server-originated calls. */
export function isSystemRole(role: string): boolean {
  return role.startsWith(SYSTEM_ROLE_PREFIX);
}

function toIdentity(claims: JsonObject): Identity {
  const claimed = Array.isArray(claims.roles)
    ? (claims.roles as string[])
    : typeof claims.role === "string"
      ? [claims.role]
      : [];
  // Dropped silently rather than rejecting the token: a token carrying one is far more
  // likely an IdP group that happens to collide than an attack, and failing the whole login
  // would be a denial of service triggered by someone else's directory naming.
  const roles = claimed.filter((r) => typeof r === "string" && !isSystemRole(r));
  const identity: Identity = { roles, userId: (claims.sub ?? claims.userId) as string | undefined };
  // Carry `exp` (a STANDARD claim, so the passthrough loop skips it) so a WebSocket can
  // re-check expiry per message: its identity is fixed at upgrade and never re-verified.
  if (typeof claims.exp === "number") identity.exp = claims.exp;
  // `iat` likewise, for the not-before check (a reset revokes tokens issued before it).
  if (typeof claims.iat === "number") identity.iat = claims.iat;
  // `jti` too, so one session can be revoked on its own (`revokeSessionToken`).
  if (typeof claims.jti === "string" && claims.jti !== "") identity.jti = claims.jti;
  for (const [k, v] of Object.entries(claims)) {
    if (!STANDARD_CLAIMS.has(k)) identity[k] = v; // carry custom claims (tier, …)
  }
  return identity;
}

/** Verify a session token, however it was carried (bearer header, cookie), and map its claims
 * to an Identity (system roles stripped), or null when it does not verify. The one place a
 * token becomes an identity, so every transport gets the same `toIdentity`. */
export async function verifySession(token: string, strategy: VerifyStrategy): Promise<Identity | null> {
  const claims = await strategy.verify(token);
  return claims ? toIdentity(claims) : null;
}

/** May this identity address the given tenant? Gates `X-Pramen-Tenant` so a caller
 * can't reach (or register) arbitrary tenants. Default policy:
 *  - `main` is the open default tenant: any caller may reach it (anonymous too) and
 *    data access is still governed by ACL roles (single-tenant apps live here, and
 *    issued login tokens need no `tenants` claim to use it).
 *  - other tenants: admins → any; everyone else → only tenants in their `tenants`
 *    claim; anonymous → none.
 * Customize for your tenancy model (e.g. tenant === identity.org, or a lookup). */
export function authorizeTenant(identity: Identity | null, tenant: string): boolean {
  if (tenant === "main") return true;
  if (!identity) return false;
  if (identity.roles?.includes("admin")) return true;
  const allowed = Array.isArray(identity.tenants) ? (identity.tenants as string[]) : [];
  return allowed.includes(tenant);
}

export function isAdmin(identity: Identity | null): boolean {
  return identity?.roles?.includes("admin") ?? false;
}
