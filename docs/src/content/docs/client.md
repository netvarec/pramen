---
title: Clients
order: 11
summary: Typed RPC and live subscriptions from the browser with @pramen/client and @pramen/react.
---

## @pramen/client

A typed client: `call()` is RPC over HTTP, `subscribe()` is a live query over an
auto-reconnecting WebSocket. It is generic over your server's handler map, so calls
are fully typed with **no runtime dependency** on the server: import the type only.

```ts
import { createClient } from "@pramen/client";
import type { app } from "../server/app"; // type-only, erased at build

const pramen = createClient<typeof app.handlers>({ url, token, tenant: "acme" });

const note = await pramen.call("createNote", { title: "hi", body: "..." }); // typed
const stop = pramen.subscribe("listNotes", undefined, { onData: (notes) => render(notes) });
```

### Cookie sessions

When the Worker sets `AUTH_COOKIE` and your sign-in flow stores the session in an `HttpOnly`
cookie (see [Cookie sessions](/docs/auth-and-tenancy#cookie-sessions-on-rpc-and-live-auth_cookie)),
create the client on the **same origin**, **without a token**, with `cookieSession: true`:

```ts
const pramen = createClient<typeof app.handlers>({
  url: location.origin,
  cookieSession: true,
  onUnauthorized: () => location.assign("/sign-in"), // the cookie expired or was revoked
});
```

`call()` sends `credentials: "same-origin"` (never `"include"`: the Worker refuses a
cross-origin cookie anyway), and the live socket's url carries no `?token=`; the browser attaches
the cookie to both. The client passes `credentials` itself, so a `fetchImpl` wrapper that sets
`credentials: "include"` is overridden. `onUnauthorized` fires when the cookie is refused (a
`401`, or the socket's upgrade closed `4401`); the Worker has already cleared it, on the `401`
and on the socket's handshake alike. When a call's answer moved the cookie to a new token
(`changePassword` and `refreshSession` do; the Worker marks the response with
`x-pramen-session-rotated`), the client reconnects the live socket under it. An **open** socket
closed `4401` (the server re-checks the session on every frame) reconnects only if such a
rotation happened since it opened, waiting for calls still in flight to report one; otherwise
the cookie expired or another tab cleared it, so `onUnauthorized` fires rather than the socket
coming back anonymous. After your sign-in route has set a new cookie, call
`pramen.setToken(undefined)` to bring the live socket back: there is no token to set, and the
socket stays down until then (or until a new `subscribe` opens it). A socket opened from another origin is not refused:
the cookie is ignored there and the socket is anonymous. A client **without** `cookieSession`
that still carries a stale cookie (an anonymous public page, say) reconnects anonymously once
the Worker has cleared it, and reports nothing. Without `cookieSession` a token-less `401` is
not treated as a refused session, since it is usually a handler's own answer (a wrong password
on `login`); with it, such a handler `401` fires `onUnauthorized` too, as it does for a client
holding a token, so sign users in through your own route rather than `call("login")`.

> **Fronting pramen with a meta-framework?** Handlers are matched at the exact path
> `POST /rpc/<handler>`. A framework that enforces trailing slashes (e.g. Astro's
> `trailingSlash: 'always'`) **308-redirects** `/rpc/x` → `/rpc/x/`, and browsers **drop
> the POST body on the redirect**, so the call silently arrives empty. Set
> `trailingSlash: 'ignore'` (or `'never'`) for the API routes.

## @pramen/react

Hooks that re-render on every server push:

```tsx
import { useLiveQuery, useMutation } from "@pramen/react";

function Notes({ pramen }) {
  const { data, loading } = useLiveQuery(pramen, "listNotes");
  const createNote = useMutation(pramen, "createNote");

  if (loading) return <p>Loading…</p>;
  return (
    <>
      <ul>{data.map((n) => <li key={n.id}>{n.title}</li>)}</ul>
      <button onClick={() => createNote({ title: "New", body: "" })}>Add</button>
    </>
  );
}
```

Because the client is generic over `typeof app.handlers`, handler names, inputs, and
result shapes are all checked at compile time, so a typo or a wrong input type is a
build error, not a runtime surprise.
