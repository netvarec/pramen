---
title: Live Queries
order: 7
summary: Subscribe to a query over a WebSocket and receive a push on every relevant mutation.
---

Connect to `ws://<host>/live` and subscribe to a query by name. The server pushes
fresh results whenever a mutation writes a table that the query reads, whether the
write came over HTTP *or* over the socket. Because a Durable Object sees every write
to its store (single-writer), invalidation is **exact**: only subscriptions whose
read set intersects the mutation's write set are re-run.

Subscriptions inherit the connecting identity, so every push respects the same
row-level scope and field projection as a normal read.

## Protocol

```jsonc
// client -> server
{ "type": "subscribe",   "id": "s1", "name": "listNotes" }
{ "type": "call",        "id": "c1", "name": "createNote", "input": { "title": "hi", "body": "x" } }
{ "type": "unsubscribe", "id": "s1" }

// server -> client
{ "type": "data",   "id": "s1", "result": [ /* ... */ ] }  // initial + every update
{ "type": "result", "id": "c1", "result": { /* ... */ } }  // reply to a call
{ "type": "error",  "id": "s1", "error": "..." }
```

The WebSocket uses Cloudflare's hibernation API, so idle connections don't pin the
DO in memory.

## Browser tokens

Browser WebSockets can't set headers, so `/live` also accepts the bearer token and
tenant via the query string (`?token=...&tenant=...`); the Worker folds them into
headers for the rest of the flow. The `@pramen/client` library handles this for you:
see [Clients](/docs/client).

With the opt-in cookie transport (`AUTH_COOKIE`), a same-origin socket needs no token at all:
the browser sends the session cookie with the upgrade, so nothing sensitive is in the url. The
upgrade must carry an `Origin` equal to the Worker's; from any other origin the cookie is
ignored and the socket is anonymous (never closed for it). An expired or revoked cookie closes
the socket `4401` and the handshake clears it (the close reason ends in ` (cookie cleared)`). See
[Cookie sessions](/docs/auth-and-tenancy#cookie-sessions-on-rpc-and-live-auth_cookie).

## Token expiry and revocation

The token is verified **once, at upgrade**, and the socket's identity is fixed from then
on. So that a long-lived (or hibernating) connection can't outlive its session, the DO
re-checks the token's `exp` on every message: an expired socket gets an `unauthorized`
error frame, is closed with code **4401**, and stops receiving pushes.

Revocation is re-checked the same way. Revoking a user (deactivate/delete, or a
`setSessionNotBefore` newer than the token's `iat`) or one session (`signOut`, which
revokes the token's `jti`) closes the upgrade `4401` at once (bearer or cookie alike; a
browser cannot read a refused upgrade's status), and an
**already-open** socket is refused on its next frame (`unauthorized`, "session revoked")
and closed **4401** before it receives another push. Waiting for the client to reconnect
would not be enough: the revoked client is the one that decides when to reconnect. The
DO reads the same KV entries as the Worker (one lookup per frame, and one per session per
broadcast), so the usual KV propagation delay applies.

Treat 4401 as "re-authenticate, then reconnect". Calling `setToken` on
`@pramen/client` with a token from
[`refreshSession`](/docs/auth-and-tenancy#silent-refresh) resets the socket for you. A
cookie-session client reconnects on its own after a mid-session 4401, since the cookie may have
been replaced; see [Clients](/docs/client#cookie-sessions).
