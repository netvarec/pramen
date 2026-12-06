// Request authentication shared by the Worker and by apps that embed pramen.
//
// `makeWorker` authenticates every request through `authenticateRequest`, and an app that
// shares the Worker (an Astro SSR site guarding its HTML and images, say) calls the SAME
// function for its own routes. One function, so the two cannot drift on what a valid session
// is: the strategy chosen from env (HS256 or JWKS, with aud/iss/requireExp), the system-role
// stripping in `toIdentity`, and revocation (`isIdentityRevoked`). Copying that logic into an
// app is how one of those three gets forgotten.
//
// It also holds the deployment guard (`misconfiguration`, `isLocalHost`), which both the
// Worker and `authenticateRequest` apply, and the session cookie helpers.

import { HmacStrategy, JwksStrategy, verifySession, type VerifyOptions, type VerifyStrategy } from "./auth";
import { DEV_FILES_SECRET, DEV_SECRET } from "./runtime/dev-token";
import { Kv, isIdentityRevoked } from "./runtime/kv";
import type { Identity } from "./sdk/acl";
import type { Env } from "./worker";

/** Is `hostname` (a URL's, so IPv6 keeps its brackets) a loopback name: `localhost`,
 * `*.localhost`, 127.0.0.0/8 or `[::1]`? With `lan`, also the private network names a phone on
 * the same network would use (10/8, 172.16/12, 192.168/16, 169.254/16, fc00::/7, fe80::/10,
 * `*.local`, 0.0.0.0). That is an explicit opt-in (`PRAMEN_DEV_ALLOW_LAN=true`), never the
 * default: a host the request names is no proof of where the Worker runs, and a staging box on
 * a private network serving the published dev secrets is exactly what the refusal is for. A
 * tunnel's public hostname is never local, opt-in or not. */
export function isLocalHost(hostname: string, opts: { lan?: boolean } = {}): boolean {
  const h = hostname.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h === "[::1]") return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4 && Number(v4[1]) === 127) return true;
  if (!opts.lan) return false;
  if (h.endsWith(".local") || h === "0.0.0.0") return true;
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (h.startsWith("[") && h.endsWith("]")) {
    const v6 = h.slice(1, -1);
    return /^f[cd][0-9a-f]{0,2}:/.test(v6) || /^fe[89ab][0-9a-f]?:/.test(v6); // unique-local, link-local
  }
  return false;
}

/** A deployment configuration the Worker must refuse to serve, as the log message, or
 * null when it is fine. Checked first on every request, because a Worker has no startup
 * hook that sees `env`: answering 500 to everything is the closest thing to refusing to
 * start, and unlike a per-feature check it cannot be routed around.
 *
 *  - Dev-only values on a NON-LOCAL host: `PRAMEN_DEV_SEED=true` (a known admin
 *    credential), `AUTH_SECRET` equal to the published DEV_SECRET (anyone can forge an
 *    admin token; under JWKS_URL it still signs file urls, CMS preview links and OIDC
 *    sessions wherever no dedicated secret is set), or `FILES_SECRET` equal to the
 *    published dev files secret (anyone can sign file urls). The request host is the
 *    signal, NOT a var such as APP_URL: the failure this guards against is the whole
 *    local vars block reaching a deployment, `APP_URL=http://localhost:…` included, so a
 *    var-based gate would pass in exactly the vulnerable deployment. Cloudflare routing
 *    sets the host, and a deployed route is never `localhost`.
 *  - `JWKS_URL` without both `AUTH_AUDIENCE` and `AUTH_ISSUER`, on any host: a key set
 *    alone accepts a token the same IdP minted for another client or directory, and its
 *    `roles` claim becomes authority here.
 *  - `AUTH_COOKIE` that is not a valid cookie name (an RFC 6265 token), on any host: the
 *    Worker could neither read it reliably nor clear it (`clearSessionCookie` throws).
 *  - `AUTH_COOKIE` without the `__Host-` prefix, on a non-local host: a sibling subdomain
 *    could plant, shadow or overwrite the session cookie. Exported for tests. */
export function misconfiguration(env: Env, hostname: string): string | null {
  if (env.JWKS_URL && (!env.AUTH_AUDIENCE || !env.AUTH_ISSUER)) {
    return "JWKS_URL is set without AUTH_AUDIENCE and AUTH_ISSUER. Set both, so only tokens issued for this service are accepted.";
  }
  // Checked on every host: an invalid name otherwise surfaced on a local host as an uncaught
  // throw from `clearSessionCookie` (a bare 500 with no pramen log line).
  if (env.AUTH_COOKIE && !COOKIE_NAME.test(env.AUTH_COOKIE)) {
    return `AUTH_COOKIE '${env.AUTH_COOKIE}' is not a valid cookie name. Use letters, digits and !#$%&'*+-.^_\`|~ only, no spaces, ';' or '=' (e.g. __Host-pramen).`;
  }
  if (isLocalHost(hostname, { lan: env.PRAMEN_DEV_ALLOW_LAN === "true" })) return null;
  // A session cookie without `__Host-` can be set by any sibling subdomain (Domain=parent):
  // planted to sign the user in as someone else, shadowed, or overwritten to sign them out.
  // `__Host-` makes the browser refuse all of that. Local plain-http dev drops the prefix by
  // itself (`sessionCookieName`), so only a deployed host must name it.
  if (env.AUTH_COOKIE && !env.AUTH_COOKIE.startsWith("__Host-")) {
    return `AUTH_COOKIE '${env.AUTH_COOKIE}' has no __Host- prefix. Name it __Host-<name> (e.g. __Host-pramen), so no sibling subdomain can plant or overwrite the session cookie.`;
  }
  const dev = [
    { hit: env.PRAMEN_DEV_SEED === "true", what: "PRAMEN_DEV_SEED=true", fix: "PRAMEN_DEV_SEED=false" },
    { hit: env.AUTH_SECRET === DEV_SECRET, what: "AUTH_SECRET is the published dev secret", fix: "AUTH_SECRET" },
    { hit: env.FILES_SECRET === DEV_FILES_SECRET, what: "FILES_SECRET is the published dev secret", fix: "FILES_SECRET" },
  ].filter((d) => d.hit);
  if (dev.length === 0) return null;
  // The second remedy is for a Worker called through a service binding in local dev: the
  // caller names the host (`https://cms/…`), and it names the same one on a deployment, so it
  // can never count as local (#92). No host test tells the two cases apart, so both are said.
  // The same reason makes a binding URL that names a localhost host a bypass: the caller
  // would send it on a deployment too, so the message rules that "fix" out explicitly.
  return (
    `dev-only configuration on non-local host '${hostname}': ${dev.map((d) => d.what).join(", ")}. ` +
    `If the local env's vars reached a deployment: pass a non-local --env to oblaka and set real secrets on the deployed script. ` +
    `If this is local dev behind a service binding: set ${dev.map((d) => d.fix).join(", ")} in this Worker's .dev.vars (never deployed), secrets as fresh random values, ` +
    `and never point the binding at a localhost name to get past this check: the deployed caller would send it too.`
  );
}


// --- verification strategy -----------------------------------------------------------

/** Claim validation from env, threaded into whichever strategy the deployment uses.
 * Optional for HS256; with JWKS_URL, `misconfiguration` refuses to serve unless audience AND
 * issuer are set, so a JwksStrategy built here always checks both. */
const verifyOptsFor = (env: Env): VerifyOptions => ({
  requireExp: env.AUTH_REQUIRE_EXP === "true",
  audience: env.AUTH_AUDIENCE || undefined,
  issuer: env.AUTH_ISSUER || undefined,
});

/** JwksStrategy caches fetched public keys, so keep one per isolate rather than one per
 * request. Keyed on the URL AND the claim options it was built with: keyed on the URL alone,
 * a second env in the same isolate (a test, another app) would inherit the first one's
 * audience and issuer. A map, not one slot, so two envs alternating in one isolate do not
 * keep throwing each other's key cache away. Bounded by the configurations an isolate sees
 * (a handful). HmacStrategy is stateless. */
const jwksCache = new Map<string, JwksStrategy>();

/** The cache key of a JWKS configuration: the URL plus every claim option the strategy
 * captures at construction. Exported for tests. */
export const jwksCacheKey = (env: Env): string => {
  const opts = verifyOptsFor(env);
  return JSON.stringify([env.JWKS_URL, opts.requireExp, opts.audience, opts.issuer]);
};

/** The strategy the deployment's env selects: JWKS (RS256) when `JWKS_URL` is set, else
 * HS256 over `AUTH_SECRET`. */
export function strategyFor(env: Env): VerifyStrategy {
  const opts = verifyOptsFor(env);
  if (env.JWKS_URL) {
    const key = jwksCacheKey(env);
    let strategy = jwksCache.get(key);
    if (!strategy) jwksCache.set(key, (strategy = new JwksStrategy(env.JWKS_URL, undefined, opts)));
    return strategy;
  }
  return new HmacStrategy(env.AUTH_SECRET, opts);
}

// --- authenticateRequest ---------------------------------------------------------------

/** The default session cookie name. `__Host-` makes the browser refuse it unless it is
 * `Secure`, `Path=/` and has no `Domain`, so a sibling subdomain can never plant or shadow it. */
export const DEFAULT_SESSION_COOKIE = "__Host-pramen";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Is this a WebSocket upgrade? Header values are compared case-insensitively (RFC 6455 says
 * the `Upgrade` token is case-insensitive), and the Worker and `authenticateRequest` both ask
 * through this, so they can never disagree about which rules (the Origin check) apply. */
export function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/** Did this request come from a page on the request's own origin? `Sec-Fetch-Site:
 * same-origin` (sent by every current browser) or an `Origin` header equal to the request's
 * origin. Neither header present proves nothing, so that is NOT same-origin. Exported for apps
 * guarding their own state-changing routes (a route that sets the session cookie, say). */
export function isSameOrigin(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") === "same-origin") return true;
  const origin = request.headers.get("origin");
  return origin !== null && origin === new URL(request.url).origin;
}

/** The part of env that decides whether a private-network host counts as local dev. */
export type LocalDevEnv = Pick<Env, "PRAMEN_DEV_ALLOW_LAN">;

/** Plain http to a LOCAL host, judged exactly like `misconfiguration` judges it: loopback, and
 * private-network names only under `PRAMEN_DEV_ALLOW_LAN=true`. That is local dev, where a
 * browser drops a `Secure` cookie (and every `__Host-`/`__Secure-` name) because the page is
 * not https. Only there is the cookie downgraded; on any other host it keeps both, so a
 * plain-http production request gets no session rather than one sent in the clear. Without
 * the LAN opt-in, a proxy forwarding to `http://10.x` or `*.local` would otherwise downgrade a
 * production cookie. `request.url` must be the URL the BROWSER used (what Cloudflare hands a
 * Worker); an app that rewrites it to an internal address gets the wrong answer here. */
const insecureLocal = (url: URL, env: LocalDevEnv): boolean =>
  url.protocol === "http:" && isLocalHost(url.hostname, { lan: env.PRAMEN_DEV_ALLOW_LAN === "true" });

/** The name a session cookie actually has on this request: `name` itself, or on plain-http
 * local dev (see `insecureLocal`) the same name without its `__Host-`/`__Secure-` prefix (which
 * requires `Secure`). Setting, clearing and reading all go through this, so they always agree.
 * The env is REQUIRED (pass the Worker's env): `authenticateRequest` reads with it, so a setter
 * that left it out would name the cookie differently under `PRAMEN_DEV_ALLOW_LAN=true`. */
export function sessionCookieName(name: string, request: Request, env: LocalDevEnv): string {
  return insecureLocal(new URL(request.url), env) ? name.replace(/^__(Host|Secure)-/, "") : name;
}

/** A cookie value from the request's `Cookie` header, or null. The first occurrence wins,
 * which is safe only for a `__Host-` name: a browser refuses a `__Host-` cookie with a `Domain`
 * or a `Path` other than `/`, so no sibling subdomain can plant one. Under any other name a
 * sibling can set the same name with `Domain=<parent>` and a longer `Path`, which the browser
 * sends FIRST (cookie tossing: the victim browses as the attacker). Not URL-decoded: a JWT is base64url and dots, so it needs no decoding, and decoding a
 * malformed `%` would throw. */
function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

export interface AuthenticateRequestOptions {
  /** Also accept a session from this cookie (e.g. {@link DEFAULT_SESSION_COOKIE}). Unset: the
   * `Authorization: Bearer` header only. Use a `__Host-` name: under any other name a sibling
   * subdomain can plant a cookie that is read in place of yours (see `readCookie`). */
  cookie?: string;
  /** Refuse a cookie session on EVERY method unless the request is same-origin, not only on
   * unsafe ones. For an API where a GET can reach a state change (the Worker's /rpc). An app
   * whose GET routes are side-effect free leaves it off, so a link from another site to one
   * of its pages still arrives signed in (`SameSite=Lax` sends the cookie on that navigation). */
  sameOriginOnly?: boolean;
}

/** Who is behind a request, and how they proved it. */
export interface RequestAuth {
  /** The verified caller, or null: anonymous, `rejected` or `revoked`. Never set when either
   * flag is, so a caller that reads only this field still fails closed. */
  identity: Identity | null;
  /** A credential WAS presented and is unusable (see `reason`). Answer 401 (403 for
   * `cross_origin`); never serve it as anonymous. */
  rejected: boolean;
  /** The token verified, but its user is on the KV denylist or it was issued before the
   * user's not-before instant (a password reset, sign-out everywhere). Answer 401. */
  revoked: boolean;
  /** Where the credential came from: `"bearer"` (the Authorization header, which wins when
   * both are present), `"cookie"`, or null when there was none. */
  via: "bearer" | "cookie" | null;
  /** Why it was `rejected`: `"invalid"` (the token did not verify: expired, forged, a rotated
   * key) or `"cross_origin"` (a cookie on a request that did not come from this origin).
   * Clear the cookie only when `via === "cookie"` (for `"invalid"` and for `revoked`): a bad
   * BEARER says nothing about the cookie, and clearing it would sign a stray header's sender out
   * of a working cookie session. Never for `"cross_origin"`, or any other site could sign the
   * user out by posting at you. */
  reason?: "invalid" | "cross_origin";
}

/** The deployment guard, applied to an embedding app's request too: the Worker refuses to
 * serve a dev-secret, unbound-JWKS or bad-`AUTH_COOKIE` configuration (`misconfiguration`),
 * and an app authenticating its own routes must not accept the tokens such a deployment would. */
function assertConfigured(env: Env, request: Request): void {
  const reason = misconfiguration(env, new URL(request.url).hostname);
  if (reason) throw new Error(`pramen: refusing to authenticate: ${reason}`);
}

/** Authenticate a request exactly as the pramen Worker does.
 *
 * Reads `Authorization: Bearer` and, when `opts.cookie` names one, the session cookie. Bearer
 * wins when both are sent, and a bearer that does not verify is rejected, never retried as
 * the cookie. Verifies with the strategy env selects (HS256 or JWKS, aud/iss/requireExp), maps
 * claims with the Worker's `toIdentity` (system `__` roles stripped), checks revocation.
 *
 * A COOKIE is sent by the browser on its own, so it gets CSRF protection: on an unsafe method
 * (anything but GET/HEAD/OPTIONS), on a WebSocket upgrade, and on every method under
 * `sameOriginOnly`, the request must be same-origin ({@link isSameOrigin}; for an upgrade, an
 * `Origin` equal to the request's), else it is `rejected` with `reason: "cross_origin"`. Keep
 * GET handlers free of side effects: a top-level navigation from another site carries a
 * `SameSite=Lax` cookie.
 *
 * Plain-http LAN dev (`PRAMEN_DEV_ALLOW_LAN`) is not a secure context, so a browser sends no
 * `Sec-Fetch-Site` there; a request without `Origin` then reads as cross-origin and is refused
 * (fails closed). Test unsafe cookie routes on localhost or https.
 *
 * Throws when the deployment is misconfigured (dev-only secrets on a non-local host, JWKS
 * without audience and issuer, an `AUTH_COOKIE` that is not a valid cookie name or, on a
 * non-local host, has no `__Host-` prefix): the condition under which the Worker refuses to
 * serve, see {@link misconfiguration}. The
 * message names the hostname and the offending settings, so catch it, log it, and answer a
 * generic 500 rather than echoing it to the visitor. */
export async function authenticateRequest(request: Request, env: Env, opts: AuthenticateRequestOptions = {}): Promise<RequestAuth> {
  assertConfigured(env, request);
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  let token: string;
  let via: "bearer" | "cookie";
  if (bearer) {
    token = bearer;
    via = "bearer";
  } else {
    const cookie = opts.cookie ? readCookie(request, sessionCookieName(opts.cookie, request, env)) : null;
    if (!cookie) return { identity: null, rejected: false, revoked: false, via: null };
    const isUpgrade = isWebSocketUpgrade(request);
    const mustBeSameOrigin = opts.sameOriginOnly || isUpgrade || !SAFE_METHODS.has(request.method.toUpperCase());
    // Every browser sends `Origin` on a WebSocket handshake, so require exactly that there.
    const sameOrigin = isUpgrade ? request.headers.get("origin") === new URL(request.url).origin : isSameOrigin(request);
    if (mustBeSameOrigin && !sameOrigin) return { identity: null, rejected: true, revoked: false, via: "cookie", reason: "cross_origin" };
    token = cookie;
    via = "cookie";
  }
  const identity = await verifySession(token, strategyFor(env));
  if (!identity) return { identity: null, rejected: true, revoked: false, via, reason: "invalid" };
  // Revocation lives in KV, so a verified token cannot be accepted without it. Checked only
  // here, after verification, so anonymous traffic needs no binding.
  if (!env.KV) throw new Error("pramen: authenticateRequest needs the KV binding (env.KV) to check session revocation");
  if (await isIdentityRevoked(new Kv(env.KV), identity)) return { identity: null, rejected: false, revoked: true, via };
  return { identity, rejected: false, revoked: false, via };
}

// --- session cookie helpers -------------------------------------------------------------

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/; // RFC 6265 token
const TOKEN_VALUE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/; // a signed JWT: three base64url segments, nothing a cookie must escape

export interface SessionCookieOptions {
  /** Cookie name, default {@link DEFAULT_SESSION_COOKIE}. Use the same name for
   * `authenticateRequest({ cookie })` and `clearSessionCookie`. */
  name?: string;
  /** Lifetime in seconds. Default: until the token's own `exp`, so the cookie never outlives
   * the session it carries (a token without `exp` gets a browser-session cookie). */
  maxAge?: number;
  /** The request being answered: decides `Secure` and the `__Host-` prefix (both dropped
   * only on plain-http local dev, see {@link sessionCookieName}). */
  request: Request;
  /** The Worker env, read only for `PRAMEN_DEV_ALLOW_LAN` (a private-network host counts as
   * local dev only under it). Required, so the name always matches what `authenticateRequest`
   * reads with the same env. */
  env: LocalDevEnv;
}

/** Seconds until the token's `exp`, read WITHOUT verifying it (it only sizes the cookie; the
 * token is verified on every use). Null when it has none or cannot be read. */
function secondsUntilExp(token: string): number | null {
  try {
    const p = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(p + "=".repeat((4 - (p.length % 4)) % 4))) as { exp?: unknown };
    return typeof payload.exp === "number" ? Math.max(0, payload.exp - Math.floor(Date.now() / 1000)) : null;
  } catch {
    return null;
  }
}

function cookieAttributes(name: string, request: Request, env: LocalDevEnv): { name: string; attrs: string } {
  if (!COOKIE_NAME.test(name)) throw new Error(`pramen: invalid cookie name '${name}'`);
  const secure = !insecureLocal(new URL(request.url), env);
  return { name: sessionCookieName(name, request, env), attrs: `Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}` };
}

/** A `Set-Cookie` value carrying a session token: `HttpOnly` (no script can read it), `Secure`,
 * `Path=/`, `SameSite=Lax` (sent on a top-level navigation from another site, never on its
 * POSTs or subresource requests), named `__Host-pramen` by default, `Max-Age` = the token's
 * remaining lifetime. On plain-http local dev it drops `Secure` and the `__Host-` prefix,
 * which the browser would otherwise refuse. */
export function sessionCookie(token: string, opts: SessionCookieOptions): string {
  if (!TOKEN_VALUE.test(token)) throw new Error("pramen: a session token must be a JWT");
  const { name, attrs } = cookieAttributes(opts.name ?? DEFAULT_SESSION_COOKIE, opts.request, opts.env);
  // A non-finite maxAge (`Number(env.UNSET)` is NaN) would print `Max-Age=NaN`, which a browser
  // ignores, turning the cookie into a browser-session one that outlives the token's lifetime.
  if (opts.maxAge !== undefined && !Number.isFinite(opts.maxAge)) throw new Error(`pramen: invalid cookie maxAge '${opts.maxAge}'`);
  const maxAge = opts.maxAge ?? secondsUntilExp(token);
  return `${name}=${token}; ${attrs}${maxAge != null ? `; Max-Age=${Math.max(0, Math.trunc(maxAge))}` : ""}`;
}

/** A `Set-Cookie` value deleting the session cookie (same name and attributes, empty value,
 * `Max-Age=0`). Takes the request because the name differs on plain-http local dev. */
export function clearSessionCookie(opts: { name?: string; request: Request; env: LocalDevEnv }): string {
  const { name, attrs } = cookieAttributes(opts.name ?? DEFAULT_SESSION_COOKIE, opts.request, opts.env);
  return `${name}=; ${attrs}; Max-Age=0`;
}
