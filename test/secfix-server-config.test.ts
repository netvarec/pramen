// Security regressions for the Worker's deployment-configuration guard (`misconfiguration`
// in packages/server/src/worker.ts), driven through the real makeWorker:
//
//  - Dev-only values (PRAMEN_DEV_SEED, the published DEV_SECRET / dev FILES_SECRET) on a
//    non-local host: the documented deploy rendered oblaka's LOCAL vars into production,
//    so an anonymous client signed in as the seeded admin or forged an admin token. The
//    Worker now refuses every request there (500), whatever the vars say about APP_URL.
//  - JWKS_URL without AUTH_AUDIENCE + AUTH_ISSUER: a token the same IdP minted for any other
//    client or directory authenticated, roles claim included. Refused the same way.
//
// Plus the not-before KV helpers, per-session (jti) revocation through the real Worker,
// callPrivileged's identity on the DO path, and `authenticateRequest` + the session cookie
// helpers (the Worker's verification for an app embedding pramen), including how such an
// app refreshes a cookie session.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isLocalHost, makeWorker, misconfiguration, callPrivileged, type Env } from "../packages/server/src/worker";
import { DEV_FILES_SECRET, DEV_SECRET, signDevToken } from "../packages/server/src/runtime/dev-token";
import { Kv, isIdentityRevoked, isIssuedBeforeNotBefore, setSessionNotBefore, denySession, revokeSessionToken, isTokenRevoked } from "../packages/server/src/runtime/kv";
import { authenticateRequest, clearSessionCookie, DEFAULT_SESSION_COOKIE, isWebSocketUpgrade, jwksCacheKey, sessionCookie, sessionCookieName, strategyFor } from "../packages/server/src/request-auth";
import { authHandlers } from "../packages/auth/src/index";
import { claims, harness, SECRET as AUTH_TEST_SECRET } from "./secfix-auth-harness";

function makeKv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => ({ keys: [...m.keys()].map((name) => ({ name })), list_complete: true }),
  };
}

/** A fake DO namespace that records what it was sent and answers ok. */
function fakeDo() {
  const seen: Request[] = [];
  return {
    seen,
    PRAMEN: { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => (seen.push(r), Response.json({ ok: true, result: "do-reached" })) }) },
  };
}

const app = { schema: {}, handlers: {} } as never;
const ectx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;
const LOCAL_VARS = {
  AUTH_SECRET: DEV_SECRET,
  FILES_SECRET: DEV_FILES_SECRET,
  PRAMEN_DEV_SEED: "true",
  APP_URL: "http://localhost:8787",
};

async function hit(env: Record<string, unknown>, url: string, init: RequestInit = {}) {
  const { PRAMEN } = fakeDo();
  const res = await makeWorker(app).fetch(new Request(url, init), { KV: makeKv(), PRAMEN, FILES: {}, ...env } as never, ectx);
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}

describe("isLocalHost", () => {
  test("by default only loopback is local", () => {
    for (const h of ["localhost", "127.0.0.1", "127.3.4.5", "[::1]", "pramen.localhost"]) expect(isLocalHost(h)).toBe(true);
    for (const h of ["app.example.com", "local-pramen.acme.workers.dev", "localhost.evil.com", "10.0.0.1", "192.168.1.20", "mac.local", "0.0.0.0", "[fd12::1]"]) {
      expect(isLocalHost(h)).toBe(false);
    }
  });

  test("with the LAN opt-in the private ranges are local too; public names never are", () => {
    for (const h of ["0.0.0.0", "10.0.0.1", "172.16.4.2", "172.31.255.1", "192.168.1.20", "169.254.3.3", "mac.local", "[fd12:3456::1]", "[fe80::1]"]) {
      expect(isLocalHost(h, { lan: true })).toBe(true);
    }
    for (const h of ["172.32.0.1", "192.169.1.1", "8.8.8.8", "abc.ngrok-free.app", "[2001:db8::1]", "10.0.0.1.evil.com"]) expect(isLocalHost(h, { lan: true })).toBe(false);
  });

  test("the local vars are refused on a LAN address unless PRAMEN_DEV_ALLOW_LAN=true", async () => {
    expect((await hit(LOCAL_VARS, "http://192.168.1.20:8787/rpc/login", { method: "POST" })).status).toBe(500);
    expect((await hit({ ...LOCAL_VARS, PRAMEN_DEV_ALLOW_LAN: "true" }, "http://192.168.1.20:8787/rpc/login", { method: "POST" })).status).not.toBe(500);
  });
});

describe("dev-only values on a deployed host", () => {
  test("the rendered local vars block is refused on a deployed host, every path included", async () => {
    for (const path of ["/rpc/login", "/admin/migrations?tenant=main", "/tenants", "/files/download?t=x", "/"]) {
      const r = await hit(LOCAL_VARS, `https://local-pramen.acme.workers.dev${path}`, { method: path.startsWith("/rpc") ? "POST" : "GET" });
      expect(r.status).toBe(500);
      expect(r.body).toEqual({ ok: false, error: "server misconfigured", code: "internal" });
    }
  });

  test("each dev value on its own is enough", () => {
    const host = "app.example.com";
    expect(misconfiguration({ PRAMEN_DEV_SEED: "true", AUTH_SECRET: "real-secret-xxxxxxxx" } as Env, host)).toContain("PRAMEN_DEV_SEED");
    expect(misconfiguration({ AUTH_SECRET: DEV_SECRET } as Env, host)).toContain("AUTH_SECRET");
    expect(misconfiguration({ AUTH_SECRET: "real-secret-xxxxxxxx", FILES_SECRET: DEV_FILES_SECRET } as Env, host)).toContain("FILES_SECRET");
  });

  test("a service binding host is refused like any other, and the message names what .dev.vars must override", async () => {
    // `env.CMS.fetch("https://cms/…")` names the same host in dev and on a deployment, so it
    // can't be local (#92). The refusal stands; the message carries the local remedy.
    const r = await hit(LOCAL_VARS, "https://cms/rpc/anything", { method: "POST", body: "{}" });
    expect(r.status).toBe(500);
    expect(misconfiguration(LOCAL_VARS, "cms")).toContain("set PRAMEN_DEV_SEED=false, AUTH_SECRET, FILES_SECRET in this Worker's .dev.vars");
    expect(misconfiguration({ AUTH_SECRET: "real-secret-xxxxxxxx", FILES_SECRET: DEV_FILES_SECRET } as Env, "cms")).toContain("set FILES_SECRET in");
    expect(misconfiguration({ AUTH_SECRET: "real-secret-xxxxxxxx", PRAMEN_DEV_SEED: "true" } as Env, "cms")).toContain("set PRAMEN_DEV_SEED=false in");
    // What the remedy produces is served.
    const local = { ...LOCAL_VARS, AUTH_SECRET: "dev-3f9c1a7e5b2d4c6f8a0e1b3d5c7f9a2e", FILES_SECRET: "dev-8b1d3f5a7c9e0b2d4f6a8c1e3b5d7f9a", PRAMEN_DEV_SEED: "false" };
    expect((await hit(local, "https://cms/rpc/anything", { method: "POST", body: "{}" })).status).toBe(200);
  });

  test("APP_URL=localhost in the vars does not make a deployed host local", () => {
    expect(misconfiguration({ AUTH_SECRET: DEV_SECRET, APP_URL: "http://localhost:8787" } as unknown as Env, "app.example.com")).not.toBeNull();
  });

  test("a forged dev-secret admin token gets nowhere on a deployed host", async () => {
    const forged = await signDevToken({ sub: "attacker", roles: ["admin"], tenants: ["*"] }, DEV_SECRET);
    const r = await hit({ AUTH_SECRET: DEV_SECRET }, "https://app.example.com/tenants", { headers: { authorization: `Bearer ${forged}` } });
    expect(r.status).toBe(500);
  });

  test("local dev keeps working with the same vars", async () => {
    for (const origin of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787", "http://pramen.localhost"]) {
      const r = await hit(LOCAL_VARS, `${origin}/rpc/anything`, { method: "POST", body: "{}" });
      expect(r.status).toBe(200);
      expect(r.body?.result).toBe("do-reached");
    }
  });

  test("a production-shaped env is served normally", async () => {
    const r = await hit({ AUTH_SECRET: "a-real-production-secret-value" }, "https://app.example.com/rpc/anything", { method: "POST", body: "{}" });
    expect(r.status).toBe(200);
  });

  test("the dev AUTH_SECRET is refused under JWKS_URL too: it still signs file urls and preview links", () => {
    expect(misconfiguration({ AUTH_SECRET: DEV_SECRET, JWKS_URL: "https://idp/jwks", AUTH_AUDIENCE: "a", AUTH_ISSUER: "i" } as Env, "app.example.com")).toContain("AUTH_SECRET");
  });
});

// --- JWKS must be bound to this service -----------------------------------------

const enc = new TextEncoder();
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const kp = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "k-shared" };
async function rs256(payload: Record<string, unknown>): Promise<string> {
  const h = b64u(enc.encode(JSON.stringify({ alg: "RS256", kid: "k-shared" })));
  const p = b64u(enc.encode(JSON.stringify(payload)));
  const s = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, enc.encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(new Uint8Array(s))}`;
}

describe("JWKS_URL requires AUTH_AUDIENCE and AUTH_ISSUER", () => {
  const JWKS = "https://idp.example/jwks";
  const ISS = "https://idp.example/MY-DIRECTORY/";
  const now = Math.floor(Date.now() / 1000);

  // Serve the key set without touching the network, for this describe only.
  const withJwks = async <T>(fn: () => Promise<T>): Promise<T> => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ keys: [jwk] })) as unknown as typeof fetch;
    try {
      return await fn();
    } finally {
      globalThis.fetch = real;
    }
  };

  test("JWKS_URL alone, or with only one of the two, refuses to serve (any host)", async () => {
    const foreignAdmin = await rs256({ iss: "https://idp.example/OTHER-DIRECTORY/", aud: "some-other-client", sub: "mallory", roles: ["admin"], exp: now + 300 });
    for (const extra of [{}, { AUTH_AUDIENCE: "this-service" }, { AUTH_ISSUER: ISS }]) {
      for (const origin of ["https://app.example.com", "http://localhost:8787"]) {
        const r = await withJwks(() => hit({ JWKS_URL: JWKS, ...extra }, `${origin}/tenants`, { headers: { authorization: `Bearer ${foreignAdmin}` } }));
        expect(r.status).toBe(500);
      }
    }
  });

  test("with both set, a foreign token is 401 and a token for this service works", async () => {
    const env = { JWKS_URL: JWKS, AUTH_AUDIENCE: "this-service", AUTH_ISSUER: ISS };
    const foreignAudience = await rs256({ iss: ISS, aud: "some-other-client", sub: "mallory", roles: ["admin"], exp: now + 300 });
    const foreignIssuer = await rs256({ iss: "https://idp.example/OTHER-DIRECTORY/", aud: "this-service", sub: "mallory", roles: ["admin"], exp: now + 300 });
    const mine = await rs256({ iss: ISS, aud: "this-service", sub: "ada", roles: ["admin"], exp: now + 300 });
    await withJwks(async () => {
      expect((await hit(env, "https://app.example.com/tenants", { headers: { authorization: `Bearer ${foreignAudience}` } })).status).toBe(401);
      expect((await hit(env, "https://app.example.com/tenants", { headers: { authorization: `Bearer ${foreignIssuer}` } })).status).toBe(401);
      expect((await hit(env, "https://app.example.com/tenants", { headers: { authorization: `Bearer ${mine}` } })).status).toBe(200);
    });
  });
});

// --- not-before helpers ----------------------------------------------------------

describe("session not-before", () => {
  test("revokes tokens issued before the instant, keeps the same second and later", async () => {
    const kv = new Kv(makeKv() as never);
    expect(await isIssuedBeforeNotBefore(kv, "ada", 100)).toBe(false); // nothing set
    await setSessionNotBefore(kv, "ada", 1000, 3600);
    expect(await isIssuedBeforeNotBefore(kv, "ada", 999)).toBe(true);
    expect(await isIssuedBeforeNotBefore(kv, "ada", 1000)).toBe(false);
    expect(await isIssuedBeforeNotBefore(kv, "ada", 1001)).toBe(false);
    expect(await isIssuedBeforeNotBefore(kv, "ada", undefined)).toBe(true); // no iat: fail closed
    expect(await isIssuedBeforeNotBefore(kv, "bob", 1)).toBe(false); // other users untouched
  });

  test("isIdentityRevoked combines the denylist and the instant; no userId is never revoked", async () => {
    const kv = new Kv(makeKv() as never);
    await setSessionNotBefore(kv, "ada", 1000, 3600);
    await denySession(kv, "bob", 3600);
    expect(await isIdentityRevoked(kv, { userId: "ada", iat: 999 })).toBe(true);
    expect(await isIdentityRevoked(kv, { userId: "ada", iat: 1000 })).toBe(false);
    expect(await isIdentityRevoked(kv, { userId: "bob", iat: 5000 })).toBe(true);
    expect(await isIdentityRevoked(kv, { roles: ["admin"] } as never)).toBe(false);
    expect(await isIdentityRevoked(kv, null)).toBe(false);
  });

  test("the entry carries a TTL clamped to KV's 60s minimum", async () => {
    const puts: unknown[] = [];
    const kv = new Kv({ ...makeKv(), put: async (_k: string, _v: string, o: unknown) => void puts.push(o) } as never);
    await setSessionNotBefore(kv, "ada", 1000, 5);
    expect(puts).toEqual([{ expirationTtl: 60 }]);
  });
});

// --- per-session revocation (jti) ------------------------------------------------

describe("per-session revocation (jti)", () => {
  const nowS = () => Math.floor(Date.now() / 1000);

  test("the entry lives exactly as long as the token, clamped to KV's 60s minimum; expired writes nothing; no exp is permanent", async () => {
    const puts: { key: string; opts: unknown }[] = [];
    const kv = new Kv({ ...makeKv(), put: async (key: string, _v: string, o?: unknown) => void puts.push({ key, opts: o }) } as never);
    expect(await revokeSessionToken(kv, "ada", "j-long", nowS() + 1800)).toBe(true);
    expect(await revokeSessionToken(kv, "ada", "j-short", nowS() + 5)).toBe(true);
    expect(await revokeSessionToken(kv, "ada", "j-dead", nowS() - 1)).toBe(true); // already dead: nothing to write
    expect(await revokeSessionToken(kv, "ada", "j-forever")).toBe(true);
    expect(puts).toHaveLength(3);
    const ttl0 = (puts[0]!.opts as { expirationTtl: number }).expirationTtl;
    expect(ttl0).toBeGreaterThanOrEqual(1799);
    expect(ttl0).toBeLessThanOrEqual(1800);
    expect(puts[1]!.opts).toEqual({ expirationTtl: 60 });
    expect(puts[2]!.opts).toBeUndefined(); // exp-less token: permanent entry
    // Fixed-length key: a hash of (sub, jti), never the raw jti.
    for (const p of puts) expect(p.key).toMatch(/^app:authRevokedJti:[0-9a-f]{64}$/);
  });

  test("isTokenRevoked: only that user's revoked jti; nothing to look up without a sub or jti; any jti length", async () => {
    const kv = new Kv(makeKv() as never);
    await revokeSessionToken(kv, "ada", "j1", nowS() + 3600);
    expect(await isTokenRevoked(kv, "ada", "j1")).toBe(true);
    expect(await isTokenRevoked(kv, "ada", "j2")).toBe(false);
    // The same jti from another user (an issuer with short or predictable ids) is not revoked.
    expect(await isTokenRevoked(kv, "bob", "j1")).toBe(false);
    expect(await isTokenRevoked(kv, "ada", undefined)).toBe(false);
    expect(await isTokenRevoked(kv, "ada", "")).toBe(false);
    expect(await isTokenRevoked(kv, "ada", 42)).toBe(false);
    expect(await isTokenRevoked(kv, undefined, "j1")).toBe(false);
    // No sub or jti: nothing written, a quiet false (so identity fields can be passed straight in).
    expect(await revokeSessionToken(kv, "ada", undefined, nowS() + 3600)).toBe(false);
    expect(await revokeSessionToken(kv, undefined, "j9", nowS() + 3600)).toBe(false);
    expect(await revokeSessionToken(kv, "ada", "", nowS() + 3600)).toBe(false);
    // A jti far past KV's 512-byte key limit still works: the key is a fixed-length hash.
    const huge = "x".repeat(4096);
    await revokeSessionToken(kv, "ada", huge, nowS() + 3600);
    expect(await isTokenRevoked(kv, "ada", huge)).toBe(true);
  });

  test("isIdentityRevoked: the revoked session only, never the same user's other sessions or a jti-less token", async () => {
    const kv = new Kv(makeKv() as never);
    await revokeSessionToken(kv, "ada", "phone", nowS() + 3600);
    expect(await isIdentityRevoked(kv, { userId: "bob", iat: 1000, jti: "phone" })).toBe(false);
    expect(await isIdentityRevoked(kv, { userId: "ada", iat: 1000, jti: "phone" })).toBe(true);
    expect(await isIdentityRevoked(kv, { userId: "ada", iat: 1000, jti: "laptop" })).toBe(false);
    expect(await isIdentityRevoked(kv, { userId: "ada", iat: 1000 })).toBe(false);
  });

  test("through the Worker: a revoked jti is 401 'session revoked'; the same user's other token and a jti-less token still serve", async () => {
    const SECRET = "a-real-production-secret-value";
    const KV = makeKv();
    const env = { AUTH_SECRET: SECRET, KV };
    const exp = nowS() + 3600;
    const phone = await signDevToken({ sub: "ada", roles: ["user"], jti: "phone", exp }, SECRET);
    const laptop = await signDevToken({ sub: "ada", roles: ["user"], jti: "laptop", exp }, SECRET);
    const legacy = await signDevToken({ sub: "ada", roles: ["user"], exp }, SECRET);
    const rpc = (t: string) => hit(env, "https://app.example.com/rpc/anything", { method: "POST", body: "{}", headers: { authorization: `Bearer ${t}` } });

    expect((await rpc(phone)).status).toBe(200);
    await revokeSessionToken(new Kv(KV as never), "ada", "phone", exp);
    const revoked = await rpc(phone);
    expect(revoked.status).toBe(401);
    expect(revoked.body).toEqual({ ok: false, error: "session revoked", code: "unauthorized" });
    expect((await rpc(laptop)).status).toBe(200);
    expect((await rpc(legacy)).status).toBe(200);
  });
});

// --- callPrivileged identity (DO path) -------------------------------------------

describe("callPrivileged identity on the DO path", () => {
  const identityOf = async (opts: Parameters<typeof callPrivileged>[1]) => {
    const { PRAMEN, seen } = fakeDo();
    await callPrivileged({ PRAMEN } as never, opts);
    return JSON.parse(seen[0]!.headers.get("x-pramen-identity")!);
  };

  test("defaults to admin, keeps an explicit [] and forwards userId", async () => {
    expect(await identityOf({ name: "x" })).toEqual({ roles: ["admin"] });
    expect(await identityOf({ name: "x", roles: [] })).toEqual({ roles: [] });
    expect(await identityOf({ name: "x", roles: ["__sys"], userId: "ada" })).toEqual({ roles: ["__sys"], userId: "ada" });
  });
});

// --- authenticateRequest: the Worker's verification for an embedding app ----------------
//
// An app sharing the Worker (an SSR site guarding pages by cookie) must authenticate exactly
// as /rpc does. Copying the logic risked dropping the system-role stripping or revocation, so
// both go through one function, and these pin that the two agree.

describe("authenticateRequest", () => {
  const SECRET = "a-real-production-secret-value";
  const ORIGIN = "https://app.example.com";
  const sign = (p: Record<string, unknown>) => signDevToken(p, SECRET);
  const envWith = (kv = makeKv()) => ({ AUTH_SECRET: SECRET, KV: kv }) as unknown as Env;
  const cookieReq = (token: string, init: { method?: string; headers?: Record<string, string>; url?: string } = {}) =>
    new Request(init.url ?? `${ORIGIN}/members`, { method: init.method ?? "GET", headers: { cookie: `theme=dark; __Host-pramen=${token}`, ...init.headers } });

  test("a cookie yields the identity the Worker forwards to the DO for the same token as bearer", async () => {
    const token = await sign({ sub: "ada", roles: ["editor", "__oidc_system"], tenants: ["acme"], tier: "gold" });
    const { PRAMEN, seen } = fakeDo();
    await makeWorker(app).fetch(new Request(`${ORIGIN}/rpc/x`, { method: "POST", body: "{}", headers: { authorization: `Bearer ${token}` } }), { KV: makeKv(), PRAMEN, FILES: {}, AUTH_SECRET: SECRET } as never, ectx);
    const forwarded = JSON.parse(seen[0]!.headers.get("x-pramen-identity")!);
    const r = await authenticateRequest(cookieReq(token), envWith(), { cookie: DEFAULT_SESSION_COOKIE });
    expect(r).toEqual({ identity: forwarded, rejected: false, revoked: false, via: "cookie" });
    // toIdentity ran: the system role is gone, custom claims and iat/exp are carried.
    expect(r.identity?.roles).toEqual(["editor"]);
    expect(r.identity).toMatchObject({ userId: "ada", tier: "gold", tenants: ["acme"] });
    expect(typeof r.identity?.iat).toBe("number");
  });

  test("no credential is anonymous; the cookie is read only when named", async () => {
    const token = await sign({ sub: "ada" });
    expect(await authenticateRequest(new Request(`${ORIGIN}/`), envWith(), { cookie: DEFAULT_SESSION_COOKIE })).toEqual({ identity: null, rejected: false, revoked: false, via: null });
    expect((await authenticateRequest(cookieReq(token), envWith())).via).toBeNull();
  });

  test("denylist and not-before revoke a cookie session, and identity is then null", async () => {
    const kv = makeKv();
    const now = Math.floor(Date.now() / 1000);
    await denySession(new Kv(kv as never), "bob", 3600);
    await setSessionNotBefore(new Kv(kv as never), "ada", now, 3600);
    const denied = await authenticateRequest(cookieReq(await sign({ sub: "bob" })), envWith(kv), { cookie: DEFAULT_SESSION_COOKIE });
    expect(denied).toEqual({ identity: null, rejected: false, revoked: true, via: "cookie" });
    const stale = await authenticateRequest(cookieReq(await sign({ sub: "ada", iat: now - 10 })), envWith(kv), { cookie: DEFAULT_SESSION_COOKIE });
    expect(stale).toEqual({ identity: null, rejected: false, revoked: true, via: "cookie" });
    const fresh = await authenticateRequest(cookieReq(await sign({ sub: "ada", iat: now })), envWith(kv), { cookie: DEFAULT_SESSION_COOKIE });
    expect(fresh.identity?.userId).toBe("ada");
  });

  test("without a KV binding a verified token throws a clear error; anonymous needs no KV", async () => {
    const noKv = { AUTH_SECRET: SECRET } as unknown as Env;
    expect((await authenticateRequest(new Request(`${ORIGIN}/`), noKv, { cookie: DEFAULT_SESSION_COOKIE })).via).toBeNull();
    // An unverifiable token is decided before revocation, so it needs no KV either.
    expect((await authenticateRequest(cookieReq("not-a-jwt"), noKv, { cookie: DEFAULT_SESSION_COOKIE })).reason).toBe("invalid");
    const token = await sign({ sub: "ada" });
    await expect(authenticateRequest(cookieReq(token), noKv, { cookie: DEFAULT_SESSION_COOKIE })).rejects.toThrow(/KV binding/);
  });

  test("a forged or expired cookie is rejected as invalid, never anonymous", async () => {
    const forged = await signDevToken({ sub: "ada", roles: ["admin"] }, "some-other-secret-entirely");
    const expired = await sign({ sub: "ada", exp: Math.floor(Date.now() / 1000) - 5 });
    for (const t of [forged, expired, "not-a-jwt"]) {
      expect(await authenticateRequest(cookieReq(t), envWith(), { cookie: DEFAULT_SESSION_COOKIE })).toEqual({ identity: null, rejected: true, revoked: false, via: "cookie", reason: "invalid" });
    }
  });

  test("CSRF: a cookie on an unsafe method must be same-origin", async () => {
    const token = await sign({ sub: "ada" });
    const auth = (headers: Record<string, string>, method = "POST") => authenticateRequest(cookieReq(token, { method, headers }), envWith(), { cookie: DEFAULT_SESSION_COOKIE });
    const crossOrigin = { identity: null, rejected: true, revoked: false, via: "cookie", reason: "cross_origin" };
    expect(await auth({ origin: "https://evil.example" })).toEqual(crossOrigin);
    expect(await auth({ "sec-fetch-site": "cross-site" })).toEqual(crossOrigin);
    expect(await auth({ "sec-fetch-site": "same-site", origin: "https://sub.example.com" })).toEqual(crossOrigin);
    expect(await auth({})).toEqual(crossOrigin); // no evidence at all is not same-origin
    expect(await auth({ origin: "https://evil.example" }, "DELETE")).toEqual(crossOrigin);
    expect((await auth({ origin: ORIGIN })).identity?.userId).toBe("ada");
    expect((await auth({ "sec-fetch-site": "same-origin" })).identity?.userId).toBe("ada");
    // A safe method is a navigation: a link from another site arrives signed in (SameSite=Lax)…
    expect((await auth({ "sec-fetch-site": "cross-site" }, "GET")).identity?.userId).toBe("ada");
    // …unless the caller asks for same-origin on every method.
    expect(await authenticateRequest(cookieReq(token, { headers: { "sec-fetch-site": "cross-site" } }), envWith(), { cookie: DEFAULT_SESSION_COOKIE, sameOriginOnly: true })).toEqual(crossOrigin);
    // A WebSocket upgrade is a GET, but needs an Origin equal to the request's.
    const ws = (origin?: string) => cookieReq(token, { headers: { upgrade: "websocket", ...(origin ? { origin } : {}) } });
    expect(await authenticateRequest(ws("https://evil.example"), envWith(), { cookie: DEFAULT_SESSION_COOKIE })).toEqual(crossOrigin);
    expect(await authenticateRequest(ws(), envWith(), { cookie: DEFAULT_SESSION_COOKIE })).toEqual(crossOrigin);
    expect((await authenticateRequest(ws(ORIGIN), envWith(), { cookie: DEFAULT_SESSION_COOKIE })).identity?.userId).toBe("ada");
  });

  test("the bearer header wins over the cookie, and a bad bearer is not retried as the cookie", async () => {
    const ada = await sign({ sub: "ada" });
    const bob = await sign({ sub: "bob" });
    const both = await authenticateRequest(cookieReq(ada, { headers: { authorization: `Bearer ${bob}` } }), envWith(), { cookie: DEFAULT_SESSION_COOKIE });
    expect(both).toMatchObject({ via: "bearer", identity: { userId: "bob" } });
    const bad = await authenticateRequest(cookieReq(ada, { headers: { authorization: "Bearer garbage" } }), envWith(), { cookie: DEFAULT_SESSION_COOKIE });
    expect(bad).toEqual({ identity: null, rejected: true, revoked: false, via: "bearer", reason: "invalid" });
    // A bearer is not ambient, so it needs no origin check.
    const post = await authenticateRequest(new Request(`${ORIGIN}/x`, { method: "POST", headers: { authorization: `Bearer ${bob}`, origin: "https://elsewhere.example" } }), envWith());
    expect(post.identity?.userId).toBe("bob");
  });

  test("the strategy follows env exactly like the Worker: AUTH_ISSUER / AUTH_REQUIRE_EXP apply", async () => {
    const noExp = await signDevToken({ sub: "ada", exp: undefined }, SECRET);
    const env = { ...envWith(), AUTH_REQUIRE_EXP: "true" } as Env;
    expect((await authenticateRequest(cookieReq(noExp), env, { cookie: DEFAULT_SESSION_COOKIE })).reason).toBe("invalid");
    const wrongIss = await sign({ sub: "ada", iss: "someone-else" });
    expect((await authenticateRequest(cookieReq(wrongIss), { ...envWith(), AUTH_ISSUER: "me" } as Env, { cookie: DEFAULT_SESSION_COOKIE })).reason).toBe("invalid");
  });

  test("makeWorker reads no cookie: without the opt-in there is no ambient session on /rpc", async () => {
    const token = await sign({ sub: "ada", roles: ["admin"] });
    const { PRAMEN, seen } = fakeDo();
    const res = await makeWorker(app).fetch(
      new Request(`${ORIGIN}/rpc/x`, { method: "POST", body: "{}", headers: { cookie: `__Host-pramen=${token}; pramen=${token}`, origin: ORIGIN } }),
      { KV: makeKv(), PRAMEN, FILES: {}, AUTH_SECRET: SECRET } as never,
      ectx,
    );
    expect(res.status).toBe(200);
    expect(seen[0]!.headers.get("x-pramen-identity")).toBeNull();
  });

  test("on https the bare (unprefixed) name is ignored; only __Host-pramen counts", async () => {
    const token = await sign({ sub: "ada" });
    const r = await authenticateRequest(new Request(`${ORIGIN}/`, { headers: { cookie: `pramen=${token}` } }), envWith(), { cookie: DEFAULT_SESSION_COOKIE });
    expect(r).toEqual({ identity: null, rejected: false, revoked: false, via: null });
    // A plain-http LAN host without the opt-in is not local dev either.
    const lan = await authenticateRequest(new Request("http://10.0.0.5/", { headers: { cookie: `pramen=${token}` } }), envWith(), { cookie: DEFAULT_SESSION_COOKIE });
    expect(lan.via).toBeNull();
  });

  test("of two cookies with the session's name, the first one counts", async () => {
    const ada = await sign({ sub: "ada" });
    const bob = await sign({ sub: "bob" });
    const r = await authenticateRequest(new Request(`${ORIGIN}/`, { headers: { cookie: `__Host-pramen=${ada}; other=1; __Host-pramen=${bob}` } }), envWith(), { cookie: DEFAULT_SESSION_COOKIE });
    expect(r.identity?.userId).toBe("ada");
  });

  test("the Upgrade header is matched case-insensitively, in the Worker and here alike", async () => {
    const token = await sign({ sub: "ada" });
    for (const upgrade of ["websocket", "WebSocket", "WEBSOCKET"]) {
      const req = new Request(`${ORIGIN}/live`, { headers: { upgrade, cookie: `__Host-pramen=${token}`, "sec-fetch-site": "same-origin" } });
      expect(isWebSocketUpgrade(req)).toBe(true);
      // Treated as an upgrade: Sec-Fetch-Site alone is not enough, an Origin is required.
      expect((await authenticateRequest(req, envWith(), { cookie: DEFAULT_SESSION_COOKIE })).reason).toBe("cross_origin");
    }
    expect(isWebSocketUpgrade(new Request(`${ORIGIN}/live`))).toBe(false);
  });

  test("refuses to authenticate where the Worker refuses to serve", async () => {
    const forged = await signDevToken({ sub: "attacker", roles: ["admin"] }, DEV_SECRET);
    const env = { AUTH_SECRET: DEV_SECRET, KV: makeKv() } as unknown as Env;
    await expect(authenticateRequest(cookieReq(forged), env, { cookie: DEFAULT_SESSION_COOKIE })).rejects.toThrow("refusing to authenticate");
    await expect(authenticateRequest(new Request(`${ORIGIN}/`), { ...envWith(), JWKS_URL: "https://idp/jwks" } as Env)).rejects.toThrow("AUTH_AUDIENCE");
    // Local dev with the dev secret is fine (the plain-http cookie has no __Host- prefix).
    const local = await authenticateRequest(
      new Request("http://localhost:4321/", { headers: { cookie: `pramen=${await signDevToken({ sub: "ada" }, DEV_SECRET)}` } }),
      env,
      { cookie: DEFAULT_SESSION_COOKIE },
    );
    expect(local.identity?.userId).toBe("ada");
  });
});

describe("JWKS strategy cache", () => {
  const base = { JWKS_URL: "https://idp/jwks", AUTH_AUDIENCE: "a", AUTH_ISSUER: "i" } as Env;
  test("keyed on the URL and every claim option; alternating envs keep their own instance", () => {
    expect(jwksCacheKey(base)).toBe(JSON.stringify(["https://idp/jwks", false, "a", "i"]));
    for (const other of [{ AUTH_AUDIENCE: "b" }, { AUTH_ISSUER: "j" }, { AUTH_REQUIRE_EXP: "true" }, { JWKS_URL: "https://idp/other" }]) {
      expect(jwksCacheKey({ ...base, ...other } as Env)).not.toBe(jwksCacheKey(base));
    }
    const a = strategyFor(base);
    const b = strategyFor({ ...base, AUTH_AUDIENCE: "b" } as Env);
    expect(b).not.toBe(a);
    expect(strategyFor(base)).toBe(a);
    expect(strategyFor({ ...base, AUTH_AUDIENCE: "b" } as Env)).toBe(b);
  });
});

describe("session cookie helpers", () => {
  const https = new Request("https://app.example.com/login", { method: "POST" });
  const local = new Request("http://localhost:4321/login", { method: "POST" });
  const lan = new Request("http://192.168.1.20:4321/login", { method: "POST" });
  const plainProd = new Request("http://app.example.com/login", { method: "POST" });
  const jwt = (exp?: number) => `${btoa('{"alg":"HS256"}')}.${btoa(JSON.stringify({ sub: "ada", ...(exp ? { exp } : {}) })).replace(/=+$/, "")}.sig`;

  test("HttpOnly, Secure, Path=/, SameSite=Lax under __Host-, Max-Age from the token's exp", () => {
    const exp = Math.floor(Date.now() / 1000) + 900;
    const c = sessionCookie(jwt(exp), { request: https, env: {} });
    expect(c).toMatch(/^__Host-pramen=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=(899|900)$/);
    expect(sessionCookie(jwt(exp), { request: https, env: {}, maxAge: 60, name: "__Host-site" })).toBe(`__Host-site=${jwt(exp)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=60`);
    expect(sessionCookie(jwt(), { request: https, env: {} })).not.toContain("Max-Age"); // no exp: browser session
    expect(clearSessionCookie({ request: https, env: {} })).toBe("__Host-pramen=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0");
  });

  test("plain-http local dev drops Secure and __Host-; a plain-http public host keeps both", () => {
    const lanDev = { PRAMEN_DEV_ALLOW_LAN: "true" };
    for (const [req, env] of [[local, {}], [lan, lanDev]] as const) {
      expect(sessionCookie(jwt(), { request: req, env })).toBe(`pramen=${jwt()}; Path=/; HttpOnly; SameSite=Lax`);
      expect(clearSessionCookie({ request: req, env })).toBe("pramen=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
      expect(sessionCookieName(DEFAULT_SESSION_COOKIE, req, env)).toBe("pramen");
    }
    expect(sessionCookie(jwt(), { request: plainProd, env: {} })).toBe(`__Host-pramen=${jwt()}; Path=/; HttpOnly; SameSite=Lax; Secure`);
  });

  test("a private-network host is local only under PRAMEN_DEV_ALLOW_LAN, like the deployment guard", () => {
    // A proxy forwarding to http://10.x or *.local must not downgrade a production cookie.
    for (const url of ["http://192.168.1.20:4321/", "http://10.0.0.5/", "http://box.local/"]) {
      const req = new Request(url);
      expect(sessionCookie(jwt(), { request: req, env: {} })).toBe(`__Host-pramen=${jwt()}; Path=/; HttpOnly; SameSite=Lax; Secure`);
      expect(sessionCookieName(DEFAULT_SESSION_COOKIE, req, { PRAMEN_DEV_ALLOW_LAN: "false" })).toBe("__Host-pramen");
      expect(sessionCookieName(DEFAULT_SESSION_COOKIE, req, { PRAMEN_DEV_ALLOW_LAN: "true" })).toBe("pramen");
    }
  });

  test("refuses a value or name that would inject attributes", () => {
    expect(() => sessionCookie("a.b.c; Domain=evil.example", { request: https, env: {} })).toThrow();
    expect(() => sessionCookie(jwt(), { request: https, env: {}, name: "x; Path=/admin" })).toThrow();
    expect(() => clearSessionCookie({ request: https, env: {}, name: "bad name" })).toThrow();
  });

  test("refuses a value that is not a signed JWT, and a non-finite maxAge", () => {
    for (const bad of ["opaque", "a.b", "a.b.", "a..c", "a.b.c.d"]) {
      expect(() => sessionCookie(bad, { request: https, env: {} })).toThrow(/JWT/);
    }
    // `Number(env.UNSET)` is NaN: printed as `Max-Age=NaN`, which browsers ignore.
    for (const maxAge of [NaN, Infinity, -Infinity]) {
      expect(() => sessionCookie(jwt(), { request: https, env: {}, maxAge })).toThrow(/maxAge/);
    }
    expect(sessionCookie(jwt(), { request: https, env: {}, maxAge: -5 })).toEndWith("; Max-Age=0");
  });
});

// --- refreshing a cookie session from an embedding app --------------------------------------
//
// `callPrivileged` presents a synthetic identity with no `iat`, so `refreshSession` (which
// refuses a token that cannot prove it postdates the last credential change) can never succeed
// through it. The documented way is the Worker's own fetch, in-process, with the cookie's token
// as a Bearer: the request runs exactly the /rpc path, with the user's real identity.

describe("refreshing a cookie session from an embedding app", () => {
  test("callPrivileged's identity cannot refresh; the verified identity can", async () => {
    const h = await harness();
    await h.run(authHandlers.signup, h.ctx(), { username: "ada", password: "correct horse", email: "ada@acme.test" });
    await h.driver.exec("UPDATE auth_users SET createdAt = ? WHERE username = 'ada'", [Date.now() - 60_000]);
    const { token } = await h.run<{ token: string }>(authHandlers.login, h.ctx(), { username: "ada", password: "correct horse" });

    // What callPrivileged({ name: "refreshSession", userId: "ada", roles: [] }) presents.
    await expect(h.run(authHandlers.refreshSession, h.ctx({ roles: [], userId: "ada", iat: undefined }))).rejects.toThrow("session is no longer valid");

    const env = { AUTH_SECRET: AUTH_TEST_SECRET, KV: makeKv() } as unknown as Env;
    const { identity } = await authenticateRequest(new Request("https://app.example.com/", { headers: { cookie: `__Host-pramen=${token}` } }), env, { cookie: DEFAULT_SESSION_COOKIE });
    const refreshed = await h.run<{ token: string }>(authHandlers.refreshSession, h.ctx(identity as never));
    expect(claims(refreshed.token).sub).toBe("ada");
  });

  test("the Worker's fetch, called in-process with the cookie's token as Bearer, forwards the real identity", async () => {
    const token = await signDevToken({ sub: "ada", roles: ["member"] }, "a-real-production-secret-value");
    const { PRAMEN, seen } = fakeDo();
    const incoming = new Request("https://app.example.com/account", { headers: { cookie: `__Host-pramen=${token}` } });
    // Same origin as the incoming request: a made-up host would trip the deployment guard.
    const res = await makeWorker(app).fetch(
      new Request(new URL("/rpc/refreshSession", incoming.url), { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }),
      { KV: makeKv(), PRAMEN, FILES: {}, AUTH_SECRET: "a-real-production-secret-value" } as never,
      ectx,
    );
    expect(res.status).toBe(200);
    const identity = JSON.parse(seen[0]!.headers.get("x-pramen-identity")!);
    expect(identity).toMatchObject({ userId: "ada", roles: ["member"] });
    expect(typeof identity.iat).toBe("number");
  });
});

// --- cookie transport on /rpc and /live (opt-in AUTH_COOKIE) -----------------------------
//
// A browser client can leave its session in an HttpOnly cookie instead of script-readable
// storage and a `?token=` url. The cookie must never become a CSRF hole: it counts only on a
// same-origin request, a socket needs a same-origin Origin, and CORS never allows credentials.

describe("cookie transport (AUTH_COOKIE)", () => {
  const SECRET = "a-real-production-secret-value";
  const ORIGIN = "https://app.example.com";
  const COOKIE = "__Host-pramen";

  // Bun's Response refuses status 101 and has no WebSocketPair: record the upgrade instead.
  const RealResponse = globalThis.Response;
  const RealPair = (globalThis as Record<string, unknown>).WebSocketPair;
  let closed: [number | undefined, string | undefined][] = [];
  class UpgradeResponse extends RealResponse {
    constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
      super(body, init?.status === 101 ? { ...init, status: 200, headers: { ...Object.fromEntries(new Headers(init.headers)), "x-upgraded": "1" } } : init);
    }
  }
  const fakeSocket = () => ({ accept() {}, close: (c?: number, r?: string) => void closed.push([c, r]) });
  beforeAll(() => {
    globalThis.Response = UpgradeResponse as unknown as typeof Response;
    (globalThis as Record<string, unknown>).WebSocketPair = class {
      0 = fakeSocket();
      1 = fakeSocket();
    };
  });
  afterAll(() => {
    globalThis.Response = RealResponse;
    (globalThis as Record<string, unknown>).WebSocketPair = RealPair;
  });

  const send = async (path: string, init: { method?: string; headers?: Record<string, string> } = {}, extra: Record<string, unknown> = {}) => {
    closed = [];
    const { PRAMEN, seen } = fakeDo();
    const res = await makeWorker({ schema: { notes: {} }, handlers: {} } as never).fetch(
      new Request(`${ORIGIN}${path}`, { method: init.method ?? "POST", body: init.method === "GET" ? undefined : "{}", headers: init.headers }),
      { KV: makeKv(), PRAMEN, FILES: {}, AUTH_SECRET: SECRET, AUTH_COOKIE: COOKIE, ...extra } as never,
      ectx,
    );
    const forwarded = seen[0]?.headers.get("x-pramen-identity");
    return { res, reached: seen.length > 0, identity: forwarded ? JSON.parse(forwarded) : null };
  };
  const token = (p: Record<string, unknown> = {}) => signDevToken({ sub: "ada", roles: ["member"], ...p }, SECRET);
  const withCookie = async (headers: Record<string, string> = {}, t?: string) => ({ cookie: `${COOKIE}=${t ?? (await token())}`, ...headers });

  test("a same-origin /rpc call is authenticated by the cookie", async () => {
    const viaOrigin = await send("/rpc/x", { headers: await withCookie({ origin: ORIGIN }) });
    expect(viaOrigin.res.status).toBe(200);
    expect(viaOrigin.identity).toMatchObject({ userId: "ada", roles: ["member"] });
    const viaFetchSite = await send("/rpc/x", { headers: await withCookie({ "sec-fetch-site": "same-origin" }) });
    expect(viaFetchSite.identity).toMatchObject({ userId: "ada" });
  });

  test("without AUTH_COOKIE the cookie is ignored: the call is anonymous", async () => {
    const r = await send("/rpc/x", { headers: await withCookie({ origin: ORIGIN }) }, { AUTH_COOKIE: undefined });
    expect(r.res.status).toBe(200);
    expect(r.identity).toBeNull();
  });

  test("a cross-site request carrying the cookie is refused (403), never run, cookie kept", async () => {
    for (const headers of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, {}]) {
      const r = await send("/rpc/x", { headers: await withCookie(headers) });
      expect(r.res.status).toBe(403);
      expect(r.reached).toBe(false);
      expect(r.res.headers.get("set-cookie")).toBeNull();
    }
    // A GET too: /rpc reaches a handler on GET, and a top-level navigation carries a Lax cookie.
    const nav = await send("/rpc/x", { method: "GET", headers: await withCookie({ "sec-fetch-site": "cross-site" }) });
    expect(nav.res.status).toBe(403);
    expect(nav.reached).toBe(false);
  });

  test("an unusable cookie is 401 with a Set-Cookie that clears it", async () => {
    const kv = makeKv();
    await denySession(new Kv(kv as never), "bob", 3600);
    const expired = await token({ exp: Math.floor(Date.now() / 1000) - 5 });
    const bad = await send("/rpc/x", { headers: await withCookie({ origin: ORIGIN }, expired) });
    expect(bad.res.status).toBe(401);
    expect(bad.res.headers.get("set-cookie")).toBe("__Host-pramen=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0");
    const revoked = await send("/rpc/x", { headers: await withCookie({ origin: ORIGIN }, await token({ sub: "bob" })) }, { KV: kv });
    expect(revoked.res.status).toBe(401);
    expect((await revoked.res.json()) as unknown).toMatchObject({ error: "session revoked" });
    expect(revoked.res.headers.get("set-cookie")).toContain("Max-Age=0");
    // CORS rebuilds the response; the clearing header must survive it.
    const underCors = await send("/rpc/x", { headers: await withCookie({ origin: ORIGIN }, expired) }, { CORS_ORIGINS: "*" });
    expect(underCors.res.status).toBe(401);
    expect(underCors.res.headers.get("set-cookie")).toContain("Max-Age=0");
    // A rejected BEARER is not a cookie: nothing to clear.
    const bearer = await send("/rpc/x", { headers: { authorization: `Bearer ${expired}` } });
    expect(bearer.res.status).toBe(401);
    expect(bearer.res.headers.get("set-cookie")).toBeNull();
  });

  test("a bearer token still wins over the cookie, from any origin", async () => {
    const bob = await token({ sub: "bob" });
    const r = await send("/rpc/x", { headers: await withCookie({ origin: "https://other.example", authorization: `Bearer ${bob}` }) }, { CORS_ORIGINS: "*" });
    expect(r.identity).toMatchObject({ userId: "bob" });
  });

  test("CORS `*` never authenticates by cookie and never allows credentials", async () => {
    const cross = await send("/rpc/x", { headers: await withCookie({ origin: "https://allowed.example" }) }, { CORS_ORIGINS: "*" });
    expect(cross.res.status).toBe(403);
    expect(cross.reached).toBe(false);
    const listed = await send("/rpc/x", { headers: await withCookie({ origin: "https://allowed.example" }) }, { CORS_ORIGINS: "https://allowed.example" });
    expect(listed.res.status).toBe(403);
    for (const r of [cross, listed]) expect(r.res.headers.get("access-control-allow-credentials")).toBeNull();
    const preflight = await send("/rpc/x", { method: "OPTIONS", headers: { origin: "https://allowed.example" } }, { CORS_ORIGINS: "*" });
    expect(preflight.res.status).toBe(204);
    expect(preflight.res.headers.get("access-control-allow-credentials")).toBeNull();
    const same = await send("/rpc/x", { headers: await withCookie({ origin: ORIGIN }) }, { CORS_ORIGINS: "*" });
    expect(same.identity).toMatchObject({ userId: "ada" });
    expect(same.res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  const ws = (headers: Record<string, string>) => ({ method: "GET", headers: { upgrade: "websocket", ...headers } });

  test("a /live upgrade uses the cookie only with a same-origin Origin; otherwise it is ignored (anonymous), not closed", async () => {
    const same = await send("/live", ws(await withCookie({ origin: ORIGIN })));
    expect(same.reached).toBe(true);
    expect(same.identity).toMatchObject({ userId: "ada" });
    for (const headers of [{ origin: "https://evil.example" }, { "sec-fetch-site": "same-origin" }, { origin: "null" }, { origin: "http://app.example.com" }]) {
      const r = await send("/live", ws(await withCookie(headers)));
      expect(r.reached).toBe(true);
      expect(r.identity).toBeNull(); // anonymous: the cookie was not used
      expect(closed).toEqual([]);
      expect(r.res.headers.get("set-cookie")).toBeNull(); // and not cleared
    }
  });

  test("an invalid or revoked cookie on /live is closed 4401 and cleared on the handshake", async () => {
    const expired = await token({ exp: Math.floor(Date.now() / 1000) - 5 });
    const bad = await send("/live", ws(await withCookie({ origin: ORIGIN }, expired)));
    expect(bad.reached).toBe(false);
    // The reason says the handshake cleared the cookie, which the client reads as "the session
    // is over" (versus a mid-session close by the DO, after which the cookie may be rotated).
    expect(closed).toEqual([[4401, "invalid or expired token (cookie cleared)"]]);
    expect(bad.res.headers.get("set-cookie")).toBe("__Host-pramen=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0");
    const kv = makeKv();
    await denySession(new Kv(kv as never), "bob", 3600);
    const revoked = await send("/live", ws(await withCookie({ origin: ORIGIN }, await token({ sub: "bob" }))), { KV: kv });
    expect(revoked.reached).toBe(false);
    expect(closed).toEqual([[4401, "session revoked (cookie cleared)"]]);
    expect(revoked.res.headers.get("set-cookie")).toContain("Max-Age=0");
    // A revoked BEARER upgrade is closed 4401 too (a JSON 401 read as a failed connection the
    // client retried), with nothing to clear and so no marker.
    const bearer = await send("/live", ws({ authorization: `Bearer ${await token({ sub: "bob" })}` }), { KV: kv });
    expect(bearer.reached).toBe(false);
    expect(closed).toEqual([[4401, "session revoked"]]);
    expect(bearer.res.headers.get("set-cookie")).toBeNull();
  });

  test("Origin: null and an http/https mismatch are cross-origin on HTTP", async () => {
    for (const origin of ["null", "http://app.example.com", "https://app.example.com:8443"]) {
      const r = await send("/rpc/x", { headers: await withCookie({ origin }) });
      expect(r.res.status).toBe(403);
      expect(r.reached).toBe(false);
    }
  });

  test("AUTH_COOKIE must be a __Host- name on a deployed host (no sibling-subdomain cookie tossing)", async () => {
    for (const name of ["pramen", "__Secure-pramen", "__host-pramen", "__Host-a;b"]) {
      expect(misconfiguration({ AUTH_SECRET: SECRET, AUTH_COOKIE: name } as Env, "app.example.com")).toContain("AUTH_COOKIE");
      expect((await send("/rpc/x", { headers: { origin: ORIGIN } }, { AUTH_COOKIE: name })).res.status).toBe(500);
    }
    expect(misconfiguration({ AUTH_SECRET: SECRET, AUTH_COOKIE: "__Host-pramen" } as Env, "app.example.com")).toBeNull();
    expect(misconfiguration({ AUTH_SECRET: SECRET, AUTH_COOKIE: "pramen" } as Env, "localhost")).toBeNull(); // local dev
  });

  test("an invalid AUTH_COOKIE name is refused on EVERY host, with a message naming the real problem", async () => {
    for (const name of ["__Host-a;b", "my session", "a=b"]) {
      for (const host of ["app.example.com", "localhost"]) {
        const reason = misconfiguration({ AUTH_SECRET: SECRET, AUTH_COOKIE: name } as Env, host);
        expect(reason).toContain("is not a valid cookie name");
        expect(reason).not.toContain("__Host- prefix");
      }
    }
    // On a local host it used to be an uncaught throw from clearSessionCookie; now a logged 500.
    const res = await makeWorker(app).fetch(
      new Request("http://localhost:8787/rpc/x", { method: "POST", body: "{}", headers: { origin: "http://localhost:8787", cookie: "my session=junk" } }),
      { KV: makeKv(), AUTH_SECRET: SECRET, AUTH_COOKIE: "my session" } as never,
      ectx,
    );
    expect(res.status).toBe(500);
    // A valid name without the prefix gets the prefix message, and only on a deployed host.
    expect(misconfiguration({ AUTH_SECRET: SECRET, AUTH_COOKIE: "pramen" } as Env, "app.example.com")).toContain("has no __Host- prefix");
  });

  test("the cookie is read on /rpc and /live only: elsewhere it is no credential (no 403, no 401, no clearing)", async () => {
    const expired = await token({ exp: Math.floor(Date.now() / 1000) - 5 });
    // A signed-in browser opening a URL from the address bar: Sec-Fetch-Site: none, no Origin.
    for (const t of [undefined, expired]) {
      const r = await send("/", { method: "GET", headers: await withCookie({ "sec-fetch-site": "none" }, t) });
      expect(r.res.status).toBe(200);
      expect(r.res.headers.get("set-cookie")).toBeNull();
    }
    // The admin routes see an anonymous caller (bearer only there), not a cross-origin refusal.
    const admin = await send("/admin/schema", { method: "GET", headers: await withCookie({ "sec-fetch-site": "none" }) });
    expect(((await admin.res.json()) as { error?: string }).error).not.toContain("cross-origin");
    // /rpc still refuses it cross-origin.
    expect((await send("/rpc/x", { method: "GET", headers: await withCookie({ "sec-fetch-site": "none" }) })).res.status).toBe(403);
  });

  describe("a session-issuing handler on a cookie call moves the cookie to the new token", () => {
    // A worker whose DO answers `result` for any /rpc, and whose `rotate` handler declares
    // `issuesSession` (`plain` does not).
    const rpc = async (name: string, result: unknown, headers: Record<string, string>, extra: Record<string, unknown> = {}) => {
      const PRAMEN = { idFromName: (n: string) => n, get: () => ({ fetch: async () => Response.json({ ok: true, result }) }) };
      const handlers = { rotate: { kind: "mutation", run: () => null, issuesSession: true }, plain: { kind: "mutation", run: () => null } };
      return makeWorker({ schema: { notes: {} }, handlers } as never).fetch(
        new Request(`${ORIGIN}/rpc/${name}`, { method: "POST", body: "{}", headers }),
        { KV: makeKv(), PRAMEN, FILES: {}, AUTH_SECRET: SECRET, AUTH_COOKIE: COOKIE, ...extra } as never,
        ectx,
      );
    };

    test("same user: Set-Cookie carries the new token, body unchanged", async () => {
      const next = await token({ exp: Math.floor(Date.now() / 1000) + 600 });
      const res = await rpc("rotate", { ok: true, token: next }, await withCookie({ origin: ORIGIN }));
      expect(res.status).toBe(200);
      const set = res.headers.get("set-cookie")!;
      expect(set.startsWith(`${COOKIE}=${next};`)).toBe(true);
      expect(set).toContain("HttpOnly");
      expect(res.headers.get("x-pramen-session-rotated")).toBe("1"); // the client's cue to move its socket
      expect(((await res.json()) as { result: { token: string } }).result.token).toBe(next);
      // CORS rebuilds the response: the header survives.
      const underCors = await rpc("rotate", { token: next }, await withCookie({ origin: ORIGIN }), { CORS_ORIGINS: "*" });
      expect(underCors.headers.get("set-cookie")).toContain(next);
    });

    test("never for another user, a non-session token, an undeclared handler, a bearer or an anonymous call", async () => {
      const otherUser = await token({ sub: "mallory" });
      const forged = await signDevToken({ sub: "ada" }, "some-other-secret-value");
      const own = await token();
      const cases: [string, unknown, Record<string, string>][] = [
        ["rotate", { token: otherUser }, await withCookie({ origin: ORIGIN })],
        ["rotate", { token: forged }, await withCookie({ origin: ORIGIN })],
        ["rotate", { token: "not-a-jwt" }, await withCookie({ origin: ORIGIN })],
        ["rotate", { nothing: true }, await withCookie({ origin: ORIGIN })],
        ["plain", { token: own }, await withCookie({ origin: ORIGIN })],
        ["rotate", { token: own }, { origin: ORIGIN, authorization: `Bearer ${own}` }],
        ["rotate", { token: own }, { origin: ORIGIN }],
      ];
      for (const [name, result, headers] of cases) {
        const res = await rpc(name, result, headers);
        expect(res.status).toBe(200);
        expect(res.headers.get("set-cookie")).toBeNull();
        expect(res.headers.get("x-pramen-session-rotated")).toBeNull();
      }
    });
  });
});
