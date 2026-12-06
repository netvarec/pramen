---
title: Auth & Tenancy
order: 6
summary: JWT verification (HS256 or RS256/JWKS), the optional @pramen/auth login package (password, magic link, user management), and per-tenant authorization.
---

The Worker verifies a **bearer JWT** (WebCrypto), checks `exp`/`nbf`, and maps
claims to an `Identity`: `sub` → `userId`, `roles`/`role` → roles, and any custom
claims pass through. A request with **no** bearer token is anonymous. A request whose
token does not verify (expired, forged, malformed, signed with a rotated secret or key)
is answered `401 {"ok":false,"code":"unauthorized","error":"invalid or expired token"}`
and never runs: it is *not* served as anonymous, which would answer "your session is
over" with a `403` that reads like "you may not see this". A `/live` upgrade with such a
token, or with a revoked one, is accepted and closed at once with code `4401`, because a
browser cannot read the status of a refused upgrade. `@pramen/client` turns both into one `onUnauthorized`
callback (it drops the token first, so a sign-in call still goes through). The trusted
identity is forwarded to the DO, which never re-derives it.

The core is **verify-only**: bring your own identity provider (any HS256/JWKS
issuer). When you don't want a third-party IdP, the optional **`@pramen/auth`**
package issues tokens the verifier accepts (see [Login with @pramen/auth](#login-with-pramenauth)).

## Verification strategies

Verification is pluggable via `VerifyStrategy` (`src/auth.ts`), selected from env:

### HS256: shared secret (default)

`HmacStrategy` verifies with the symmetric secret in `AUTH_SECRET` (dev value in
`wrangler.jsonc`; production via `wrangler secret put AUTH_SECRET`). Good for
internal services and the test suite.

### RS256 via JWKS

Set `JWKS_URL` to your identity provider's JWKS endpoint (Auth0, Clerk, Cognito, …).
`JwksStrategy` then verifies tokens asymmetrically against the fetched public keys:

- keys are **cached** (TTL) and selected by the token's `kid`
- an unknown `kid` triggers one forced refetch to pick up **key rotation**
- stale keys are kept if a refetch fails

When `JWKS_URL` is set it takes over from `AUTH_SECRET`, and it **requires**
`AUTH_AUDIENCE` and `AUTH_ISSUER`. A key set alone binds a token only to the IdP, not to
this service: the same keys sign tokens for every other client (and, on a multi-tenant
IdP, every other directory), and their `roles` / `tenants` claims would become authority
here. With either one missing, the Worker refuses to serve: every request gets `500`
(`server misconfigured`) and the reason is logged once per isolate. A Worker has no startup
hook that sees `env`, so this is its form of refusing to start.

```jsonc
// wrangler vars / secrets
{
  "JWKS_URL": "https://your-tenant.auth0.com/.well-known/jwks.json",
  "AUTH_AUDIENCE": "https://api.your-app.example", // the token's `aud` must contain it
  "AUTH_ISSUER": "https://your-tenant.auth0.com/"  // the token's `iss` must equal it
}
```

### Dev-only values never serve a deployment

The local `oblaka.ts` env carries values that are public by design: the dev
`AUTH_SECRET` and `FILES_SECRET` (anyone can sign tokens with them) and
`PRAMEN_DEV_SEED=true` (a known demo admin). If they reach a deployment, the Worker answers
every request on a non-local host with `500` and logs why. Local means `localhost`,
`127.0.0.1`, `[::1]` and `*.localhost`; the request host is the signal, not a var such as
`APP_URL`, since the failure being caught is the whole local vars block arriving at once.
The dev `AUTH_SECRET` is refused under `JWKS_URL` as well: tokens are then verified against
the IdP, but file urls and CMS preview links still fall back to `AUTH_SECRET`.

A Worker called through a **service binding** (a site calling its CMS with
`env.CMS.fetch("https://cms/…")`) sees the host the caller wrote, here `cms`. That is not
local, and it can't be: the caller sends the same string on a deployment, and a CMS
reachable only through a binding still honors tokens the site forwards to it (preview
links, form tokens), which the published dev secret lets anyone forge. So locally, override
the dev-only values in a `.dev.vars` next to that Worker's `wrangler.jsonc`. It takes
precedence over `vars` and is never deployed. The refusal message lists exactly which
values to override. Don't rename the binding URL to `https://cms.localhost/` instead: the
deployed site sends that same host, so on a deployment the check would be off.

```ini
# .dev.vars of the Worker behind the binding; generate each secret: openssl rand -hex 32
AUTH_SECRET=dev-<generated>
FILES_SECRET=dev-<generated>
# only if the local env sets it: the demo admin can't be offered on a non-local host
PRAMEN_DEV_SEED=false
```

Keep the values unquoted. On `bun run dev` (lopata) a variable exported in your shell still
beats `.dev.vars`, so don't leave an `AUTH_SECRET` exported there. Whatever signs dev tokens
has to use the new secret too: the `pramen` CLI reads `AUTH_SECRET` from its own environment,
so pass it for the one command:
`AUTH_SECRET=$(sed -n 's/^AUTH_SECRET=//p' .dev.vars) bun run pramen …`.

## Login with @pramen/auth

`@pramen/auth` is an **optional** package that issues HS256 tokens the core verifier
accepts, so an app can have logins without standing up a third-party IdP. Spread its
schema fragment into your schema and its handlers into your handler map:

```ts
import { authSchema, authHandlers } from "@pramen/auth";

const schema = defineSchema({ ...authSchema, notes: Entity(/* … */) });
const handlers = { ...authHandlers, ...yourHandlers };
```

It needs `AUTH_SECRET` in the environment. The `auth_users` table stores `username`
(the PK and JWT `sub`), a PBKDF2 `passwordHash` (a [`hidden()`](/docs/schema-and-handlers#hidden-columns)
column, never returned by a read), `roles`, a mutable unique `email`, and an
`active` flag.

- **`signup({ username, password })`** → `{ token, user }`. Roles are assigned
  server-side (default `["user"]`); a client never picks its own roles.
- **`login({ username, password })`** → `{ token, user }`. A wrong password, unknown
  user, or **deactivated** account all return `401` (no account enumeration).
- **`me()`** → the caller's `Identity`.
- **`refreshSession()`** (authenticated) → `{ token, user }` with **freshly read**
  roles and `active`, at the configured TTL. It refuses a token issued before the account's
  last credential change, or before the row itself was created.
- **`signOut()`** (authenticated) → `{ revoked }`. Revokes the caller's **own current token**
  until it expires; the user's other sessions keep working. See
  [Signing out one session](#signing-out-one-session-jti).

Token lifetime defaults to 1h; set `AUTH_SESSION_TTL_SECONDS` to tune it. It is the default
for every minter; a factory's own `sessionTtlSeconds` (`createMagicLinkAuth`,
`createOidcAuth`) overrides it for the tokens that factory mints, and revocation entries are
sized to the longest of all of them (`maxSessionTtlOf(env)`, exported for an app's own
`denySession` call). Because `refreshSession` lets a client renew silently, a short TTL costs
nothing in UX. See [Sessions & revocation](#sessions-revocation).

### OIDC (Entra, Auth0/Okta, Google Workspace)

`createOidcAuth()` adds the login flow (authorization code + PKCE) and exchanges it for a
**pramen session**, exactly as the magic link does. The IdP proves who you are once; pramen
owns the session from there, so `refreshSession`, the KV revocation denylist and role-based
ACL all keep working unchanged.

```ts
import { authSchema, createOidcAuth, oidcHandlers } from "@pramen/auth";

const oidc = createOidcAuth({
  issuer: "https://login.microsoftonline.com/<tenant>/v2.0",  // discovery does the rest
  clientId: "…",
  clientSecret: "…",                       // omit for a public client (PKCE only)
  redirectUri: "https://app.example.com/auth/oidc/callback",
  successRedirect: "https://app.example.com/signed-in",
});

export const app = {
  schema: defineSchema({ ...authSchema /* … */ }),
  handlers: { ...authHandlers, ...oidcHandlers },
  routes: [...oidc.routes],                // PRE-AUTH: a caller here has no session yet
  acl,
};
```

**How the secret reaches the provider.** A strict provider accepts the client secret only the
way the client is registered with it (Better Auth from 1.7 and Auth0 both answer any other way
with `invalid_client`). Discovery describes the provider, not your client, so the code exchange
starts with what it suggests: an `Authorization: Basic` header (`client_secret_basic`) unless
the document lists `client_secret_post` and not basic, in which case the secret goes in the
request body. If the provider answers `invalid_client`, the exchange tries the other method once;
when that works, the Worker keeps using it and logs a warning naming it. Pin the method to skip
the refused attempt:

```ts
createOidcAuth({ /* … */ tokenEndpointAuthMethod: "client_secret_post" });   // exactly this, no retry
```

**Behind the CMS editor, say where the account lives.** A provider-only deployment usually
refuses `changeEmail` and `changePassword` (changing the email detaches the account from the
provider; a local password bypasses it). Tell the editor, so its Settings screen does not offer
two forms that always fail:

```ts
createCmsHandlers({
  account: { changeEmail: false, changePassword: false, managedBy: { name: "Graphic Standard", url: "https://…/account" } },
});
```

Settings then shows "Your account is managed in Graphic Standard" with a link instead.
`managedBy.url` must be an http(s) URL.

The browser hits `/auth/oidc/start`, comes back to `/auth/oidc/callback`, and lands on
`successRedirect#token=<session>`. The token arrives in the URL **fragment**, which is never
sent to a server, so it stays out of access logs, proxies and `Referer` headers.

**Silent sign-in.** `/auth/oidc/start?prompt=none` signs in a browser that already has a
session at the provider without showing it anything: the provider redirects straight back
and the browser lands on `successRedirect#token=…` as usual. When the provider would need the
user (no session there, consent, account choice), it answers with an OIDC error instead of a
screen, and the browser lands on `successRedirect#error=login_required` (or
`interaction_required`, `consent_required`, `account_selection_required`) with **no token**.
Show your ordinary sign-in button then. A silent attempt that fails on pramen's side after the
provider said yes lands there too, with a pramen code: `account_deactivated`,
`account_conflict`, `email_not_verified`, `invalid_token` or `server_error`. Any other provider code (a
misconfigured client, an outage) is handed back the same way and logged as an error on the
server. Treat every `error=` as "show sign-in". Any `prompt` other than `none` is refused.

```ts
// On load, when there is no stored session:
const hash = new URLSearchParams(location.hash.slice(1));
if (!hash.has("token") && !hash.has("error") && !sessionStorage.getItem("oidcSilentTried")) {
  sessionStorage.setItem("oidcSilentTried", "1");
  location.assign(`/auth/oidc/start?prompt=none&returnTo=${encodeURIComponent(location.pathname + location.search)}`);
}
```

The `sessionStorage` flag is not optional: try silently **once per visit**, and never when the
fragment already carries `error=`. Without it a user with no provider session bounces between
your app and the provider forever. The error redirect is only issued to the browser that
started the attempt (the binder cookie below); a crafted callback URL gets the ordinary error
page.

**Signing out at the provider too (`endSession: true`).** An app that signs in silently on
page load has a catch: signing out of the app only drops the pramen session, the provider
session lives on, and the very next sign-in page signs the user straight back in. OpenID
Connect RP-Initiated Logout fixes that, and `endSession` wires it:

- the success fragment also carries `id_token=<the provider's ID token>` next to `token=`; keep
  it with the session (it is the provider's proof of this sign-in, needed to end it);
- `routes` gains a third route, `POST /auth/oidc/logout` (`logoutPath` to move it), with body
  `{ "idToken": "…" }`. It serves only the app's own pages (the `Origin` header must be the
  origin of `successRedirect` or `redirectUri`; a missing one is refused) and only a token
  issued within `sessionTtlSeconds` plus five minutes, so an old ID token is not a lasting
  "sign this person out" capability. It verifies the token's signature, issuer and audience
  (not `exp`: by logout it has usually expired), then calls the provider's
  `end_session_endpoint` server to server with it as `id_token_hint`. The pramen session is
  untouched: drop it in the browser as before.

| Answer | Meaning |
| --- | --- |
| 200 `{ ok: true, provider: "signed_out" }` | the provider ended its session (2xx or 3xx) |
| 403 `{ ok: false, error: "forbidden_origin" }` | not a page of this app |
| 400 `{ ok: false, error: "invalid_token" }` | missing, forged, or for another client or issuer |
| 400 `{ ok: false, error: "stale_token" }` | older than any session it could belong to, or no `iat` |
| 501 `{ ok: false, error: "unsupported" }` | no `end_session_endpoint` in discovery |
| 502 `{ ok: false, error: "provider_failed", status }` | the provider refused or was unreachable (`status: 0`), see `endSessionTimeoutMs` |
| 502 `{ ok: false, error: "server_error" }` | anything else, e.g. discovery down |

Only `signed_out` means the provider session is gone. Treat every `ok: false` as "still signed
in at the provider" and tell the user, rather than sending them to a sign-in page that would
sign them straight back in. Failures are logged without the token.

The provider decides which of its sessions ends from the token's `sid` claim, so the client
must be registered with logout enabled there. Point the editor's `signOutUrl` (see
`@pramen/cms-astro`) at a page of yours that posts the stored ID token here and then goes on
to your sign-in page; expiry still goes to `signInUrl`, so only a deliberate sign-out ends the
provider session.

**Where roles come from** is the part that differs per provider, and the part that fails
quietly if you get it wrong:

| Provider | Roles in the ID token | What to configure |
| --- | --- | --- |
| Microsoft Entra | top-level `roles` | `mapRoles: (c) => c.roles as string[]` |
| Auth0 / Okta | a namespaced claim | `mapRoles: (c) => c["https://acme.com/roles"] as string[]` |
| Google Workspace | **none** | omit `mapRoles` and manage roles in pramen |

With `mapRoles` the IdP is authoritative and its answer overwrites the stored roles on every
login, including a removal. Without it, roles live on the user's row and a first login gets
`defaultRoles`.

**Accounts are keyed on the verified email** by default, so an OIDC login lands on the same
row as a magic-link or password login for that address. A provider that does not assert
`email_verified` is refused rather than trusted, because otherwise an IdP allowing arbitrary
addresses would be a takeover path into any existing account. Use `accountKey: "sub"` to key
on the provider's opaque subject (namespaced by issuer) instead; that survives an email
change but will not link up with accounts created another way. In `sub` mode an email the
provider did not verify is not stored at all.

An email-keyed sign-in adopts an existing row only if the row has no password, or has proven
the same address (its `email` is that address and is verified). Anyone can sign up with a
victim's address as their username and a password of their own; adopting that row would share
one identity between them. Such a sign-in fails with `account_conflict` (409) and writes
nothing; an admin resolves it by deleting the row, or the owner by resetting the password
through the row's contact email. The magic link and `inviteUser` apply the same rule.

On a first sign-in, another row's **unverified** claim on the address (any signup or
`changeEmail` can write one) is released so the provider-verified owner can take it; a row
that verified the address keeps it, and the new row is stored without an email.

Deactivating a user in pramen still holds: `active = false` blocks the login even though the
IdP knows nothing about that flag.

**The profile.** Every sign-in also stores what the provider says about the person on the
user's row (`auth_users.profile`, JSON), and `me` returns it as `profile` next to `userId` and
`roles` (`null` for a user without one; an anonymous `me` is unchanged). By default it is the
standard `name` and `picture` claims, with `picture` kept only as an absolute `https:` URL;
`mapProfile` replaces that when your provider sends something else worth showing:

```ts
createOidcAuth({
  // ...
  mapProfile: (c) => ({ ...defaultOidcProfile(c), team: c["https://acme.com/team"] ?? null }),
});
```

Like roles under `mapRoles`, the provider is authoritative: each sign-in overwrites the stored
profile, and a mapper returning `null` clears it. A mapper that throws is logged and stores no
profile rather than blocking the sign-in. The editor shows `profile.name` and
`profile.picture` in its account menu (see the `account` slot in `@pramen/cms-editor`). The
profile is visible to the user and to admins, so keep tokens and secrets out of it. The column
is additive: an existing `auth_users` table gains it on the next migrate.

When using a custom users table, pass the same `table` to **every** auth factory you use:
`createAuthHandlers`, `createMagicLinkAuth`, `createOidcAuth`, `createUserHandlers`,
`createPasswordReset`, `createEmailVerification` and `authPolicies`. A factory left on the
default reads `auth_users`, finds nobody, and fails quietly: a password reset answers
`{ ok: true }` and sends nothing. Mind `refreshSession` in particular: both
`createAuthHandlers` and `createMagicLinkAuth` export one, and whichever you spread last
serves every caller. The table must have the `authSchema.auth_users` shape, including the
`profile` column. The default admin read policy includes `profile`; a custom
`adminReadFields` list must include it explicitly to expose it through `listUsers`.

A session minted from a custom table carries a `usersTable` claim, and `refreshSession`, `me`
and the self-service handlers (`changeEmail`, `changePassword`, `requestEmailVerification`)
honor a session only from their own table (no claim means `auth_users`). The JWT `sub`
is a bare username, so without it a `members` handler would reissue `auth_users`' "ada" a
token with `members`' "ada"'s roles. The KV denylist is still keyed by username alone:
deactivating or deleting "ada" in one table revokes every "ada" session, whichever table it
came from. That errs toward revoking too much, but if you run two tables, keep their
usernames disjoint.

The same holds across **stores**: the DO store and D1 each have their own users table, signed
with the same `AUTH_SECRET`. A session minted on D1 carries a `store: "d1"` claim (no claim
means the DO), and the handlers above honor a session only on the store that minted it, so a
username signed up on one store is never reissued the roles of the same-named account on the
other. Tokens minted before the claim existed are DO sessions and keep working there.

**The flow sets one cookie per sign-in attempt**, `pramen_oidc_<hash of the state>`: HttpOnly,
SameSite=Lax, scoped to the callback path, cleared when the attempt ends. Per attempt, not
per browser, because silent sign-in runs in every tab and overlapping attempts must not
overwrite each other's binder. It binds the `state` to the browser that started the
login, which is what stops login CSRF: an attacker holding a valid `state` + `code` from
their own login can otherwise feed them to a victim's browser and sign that victim in **as
the attacker**, so everything the victim then writes lands in the attacker's account. These are
the only cookies pramen uses; sessions remain bearer tokens. `Secure` is set on https and
omitted on plain http, so local dev still completes.

If your frontend **already** holds an IdP token, you do not need any of this. Set
`JWKS_URL` (plus `AUTH_ISSUER` / `AUTH_AUDIENCE`) and the core verifies it directly. See
[Verification strategies](#verification-strategies).

### Magic link (passwordless)

`createMagicLinkAuth({ sendEmail })` adds a one-time, single-use, time-boxed email
link flow. Transport is **your** choice: you supply `sendEmail`; pramen owns the
token lifecycle (a 256-bit token stored only as a SHA-256 hash, default 15-min TTL).

```ts
import { magicLinkSchema, createMagicLinkAuth } from "@pramen/auth";

const magic = createMagicLinkAuth({
  // Deliver via ctx.mail: Cloudflare Email Sending when configured (MAIL_FROM + the
  // EMAIL binding), captured in dev. See the Deferred Tasks page for ctx.mail.
  // `purpose` is "login" (asked for with requestMagicLink) or "invite" (sent by inviteUser).
  sendEmail: async (ctx, { email, token, purpose }) => {
    const link = `${ctx.env.APP_URL}/auth?token=${token}`;
    const subject = purpose === "invite" ? "You're invited" : "Your sign-in link";
    await ctx.mail.send({ to: email, subject, text: `${subject}: ${link}` });
  },
});

const schema = defineSchema({ ...authSchema, ...magicLinkSchema /* … */ });
const handlers = { ...authHandlers, ...magic /* … */ };
```

- **`requestMagicLink({ email })`** → always `{ ok: true }` (no enumeration); records the
  request, and a task after commit mints the token, persists its hash and calls `sendEmail`.
  A deactivated (or deleted) account is sent nothing, nor is an account the address owner
  could not sign into (a password account named after the address that never confirmed it, see
  below), and the task checks again right before it mints, so an account deactivated in between
  gets nothing either. Deactivating or deleting an account also deletes its outstanding links
  (magic links and password-reset links alike), so reactivating it never brings an old link back
  to life. One address gets at most one link per
  `resendCooldownSeconds` (default 60) while the earlier sign-in link is unredeemed (a pending
  invite does not count); a request inside
  the window still answers `{ ok: true }` and sends nothing. `createPasswordReset` and
  `createEmailVerification` take the same option. It stops one caller mail-bombing one inbox
  from your sending domain; a rate limit across addresses belongs at the edge. On D1, two
  requests landing at the same instant can both pass the cooldown check (no transaction spans
  it), so read it as "about one link per window", not a hard limit.
- **`loginWithMagicLink({ token })`** → `{ token, user }`. Consumes the token in one
  conditional statement (so two concurrent redemptions on D1 cannot both pass) and
  find-or-creates the user. It refuses a row with a password that never proved the address
  (see the OIDC section above), and records the proven address as the row's verified `email`
  when no other row holds it. Redeeming a link retires every other pending link for the
  address, so an accepted invite leaves no sign-in link live, and the reverse. A link
  requested before the account's last credential change (a deletion, a password reset or
  change) is refused, like a session issued before it.
- **`refreshSession()`**: the same handler `authHandlers` exposes, at this factory's
  configured TTL. Passwordless users renew without a new email round-trip.
- **`inviteUser({ email, roles?, columns? })`** (admin only) creates a passwordless account
  with those roles and sends it an **invite** link. Re-inviting an existing account resends the
  invite and leaves its roles alone; passing `columns` for one is a 400 (they are only written
  when the invite creates the account), and so is a deactivated or deleted account. An account
  that has already signed in (it has a password, or a link proved its address) is sent a
  **sign-in** link instead (`purpose: "login"`, `linkTtlSeconds`): it is not being onboarded,
  and a days-long credential in its inbox is not what a re-invite is for. Two first invites
  racing for the same address (on D1) do not fail: the one that loses answers
  `created: false` and still sends its invite, if the `columns` it passed match the winning
  row (else a 400); if that row was deleted again in between, it answers 409.

**Invites.** An invite is a magic link of its own kind (`auth_magic_links.purpose`):

- **It survives sign-in requests.** `requestMagicLink` replaces only the address's earlier
  *sign-in* link and a re-invite only the earlier invite, so someone who asks for a link while
  their invite is still in the inbox does not break it. Whichever they redeem first retires the
  other.
- **Its own lifetime: `inviteTtlSeconds`** (default `linkTtlSeconds`). An invite often waits
  days to be opened, so it is usually set longer, e.g. `7 * 24 * 3600`. That makes it a
  longer-lived credential: still stored only as a hash and good for one sign-in, but whoever
  reads the inbox within that window gets in. Pick the shortest window your users need; more
  than 30 days is refused at construction (for `linkTtlSeconds` too, since it is the default). Deactivating or deleting the account deletes its
  pending links, so reactivating it later does not bring an old invite back.
- **`sendEmail` is told which one it is** (`purpose: "login" | "invite"`), so the invite can
  say "you're invited" and the right expiry.
- **App columns on the account: `inviteColumns`.** List the extra columns of your users table
  an invite may fill, and pass their values in `inviteUser({ columns })`. They go into the same
  INSERT that creates the account, so the account never exists without them, and a NOT NULL
  column can be filled at all:

```ts
const magic = createMagicLinkAuth({
  sendEmail,
  table: "members",
  inviteColumns: ["personId"],
  inviteTtlSeconds: 7 * 24 * 3600,
  schema, // required with inviteColumns: the columns and their values are checked against it
});

await pramen.call("inviteUser", { email: "ada@example.com", roles: ["user"], columns: { personId: "p-42" } });
```

  Column names come only from the factory config, never from the request: each must be a plain
  identifier and not one of the built-in `USERS_TABLE_COLUMNS` (an invite cannot set
  `passwordHash`, `roles` or `emailVerified` around their own rules; SQLite column names are
  case-insensitive, so `EmailVerified` is refused too). `schema` is required with
  `inviteColumns`: the INSERT is raw SQL, so the ORM's per-type checks never run, and the
  schema is what each value is checked against instead (a `t.uuid()` value must parse, a
  `t.bool()` takes a boolean or 0/1, a `t.int()` an integer). A json or fileRef column cannot be
  listed. A key not listed, or a value of the wrong type, is a 400 before anything is written.
  A NOT NULL extra column without a default (a non-`username` text primary key included) must be
  listed (else construction fails), and an invite without a value for it is a 400 naming the
  column. A `generated()` column is minted by the INSERT when no value is given. The table's
  `username` must be its primary key or unique. With a NOT NULL extra column, also pass
  `signup: false`: a sign-up through `loginWithMagicLink` has no value for it.

**Invite-only: `signup: false`.** By default a magic link signs up whoever owns the address:
`loginWithMagicLink` creates the account. For a closed app (a family site, an internal tool)
pass `createMagicLinkAuth({ sendEmail, signup: false })`. Then `requestMagicLink` records and
sends nothing unless an **active** account already exists under that address, and
`loginWithMagicLink` never creates one: a link whose account is gone, or whose account was
deactivated, gets the same `invalid or expired link` 401 as a bad token. `signup` must be a
boolean; anything else (a `"false"` string from config, say) throws when the factory is built. Accounts come from `inviteUser` (or your own
handler). The response is the same `{ ok: true }` either way and the email goes out from a
task, so the answer does not say which addresses have accounts.

**Timing, in both modes.** The answer is the same, but the work behind it is not: a request
that will send a link writes a pending row and enqueues a task, and one that will not stops
after a single lookup. So response time can hint which kind an address is: under
`signup: false`, whether it has an active account; in both modes, whether its account was
deactivated or deleted, or is a password account named after the address that never confirmed
it. The gap is a few database statements (on D1, a few round trips), the
same one `requestPasswordReset` has always had, and the resend cooldown makes it a little
noisier. pramen does not pad it with dummy writes. If it matters for your app, put a rate limit
on these anonymous handlers at the edge, which also bounds how many addresses one caller can
probe.

`defaultRoles: []` alone already gives an unknown address no access. What `signup: false`
adds: the app no longer mails arbitrary addresses from its domain on anyone's request, no
empty account rows pile up, and "only invited people get in" is stated in the config instead
of following from an empty role list.

Magic-link users are keyed by their **`username`** (their email address *is* their
username), so login never resolves identity by the mutable `email` column. Declare the
`send_email` binding in `oblaka.ts` (`EmailService`); see
[Quick start: Workers binding](https://developers.cloudflare.com/email-service/).

### Migrating in existing password hashes

Moving users in from another system means importing hashes that are not PBKDF2:
bcrypt from Contember or Rails, `pbkdf2_sha256$` from Django, and so on. They cannot be
converted (that needs the plaintext), so the alternative would be forcing every user to
reset their password.

Instead, store the foreign hash under its own **scheme prefix** and register a verifier
for it. Login accepts it, then **upgrades the row to PBKDF2** on the first successful
sign-in, the one moment the plaintext is in hand:

```ts
import bcrypt from "bcryptjs";
import { registerPasswordVerifier } from "@pramen/auth";

// Call once at module scope, before any login can run.
registerPasswordVerifier("bcrypt", (password, payload) => bcrypt.compare(password, payload));
```

Import rows with the prefix applied. A bcrypt hash is itself `$2b$10$…`, so the stored
value reads `bcrypt$$2b$10$…`:

```sql
INSERT INTO auth_users (username, passwordHash, roles, email, createdAt)
VALUES (?, 'bcrypt$' || ?, '["user"]', ?, ?);
```

Nothing else changes. Users log in with their existing passwords, each row converts
silently as its owner returns, and the scheme drains away: accounts that never come
back simply keep their old hash, which costs nothing.

pramen does **not** bundle a bcrypt implementation. WebCrypto has none, so it would
mean a pure-JS library in every bundle, including the apps that never import anything.
The verifier is yours to supply.

Notes:

- **Unregistered schemes fail closed.** An unknown prefix never verifies, the same as
  before the hook existed. A verifier that throws is also treated as a failed
  verification, never a 500.
- **Only successful logins upgrade.** A wrong password, or a deactivated account,
  leaves the row untouched.
- **Timing.** The not-found path is equalized against PBKDF2. A foreign scheme with a
  different cost profile (bcrypt cost 10 is cheaper than PBKDF2-600k) is
  distinguishable by timing, which leaks *which scheme a given account uses*, roughly
  whether the account predates the migration. Usually acceptable; worth knowing.
- `resetPassword` and `changePassword` always write PBKDF2, so those paths upgrade too.

### User management

`createUserHandlers()` + `authPolicies()` add admin + self-service account management
over `auth_users`, authorized **declaratively by the ACL** (not imperative role
checks). The handlers are inert until you grant access: spread `authPolicies().admin`
into your admin role and `.self` into your authenticated-user role:

```ts
import { userHandlers, authPolicies } from "@pramen/auth";

const handlers = { ...authHandlers, ...userHandlers /* … */ };

const acl = [
  role("admin", [...authPolicies().admin, /* your other admin policies */]),
  role("user",  [...authPolicies().self,  /* your other user policies  */]),
];
```

- **Admin:** `listUsers`, `setUserRoles`, `setUserActive` (deactivate/reactivate),
  `deleteUser`. Reads are projected, so `passwordHash` is never returned.
- **Self:** `changeEmail({ email, currentPassword })` (unique, validated),
  `changePassword({ currentPassword, newPassword })`.

`deleteUser` keeps the row as an inactive **tombstone** (no password, email or profile) rather
than removing it. The username is the identity everywhere (the JWT `sub`, owner columns, CMS
history), so a freed one could be signed up again by anyone, who would then own the deleted
user's rows. The tombstone keeps every door refusing the name and frees the email for a new
account; it still shows in `listUsers` as inactive. The write is an update of `active`, so the
admin **update** policy authorizes it (`authPolicies().admin` grants it; a custom ACL must too).

`changeEmail` on an account with a password requires `currentPassword`, the same rule as
`changePassword`: the email is the password-reset channel, so a bare session that could move
it could mail itself a reset link and replace the password. A passwordless account needs none.

`changePassword` follows one rule: **an empty password slot may be filled by the session, a
filled one only by proving you know it.** An account created by `inviteUser` or a magic-link
login has no `passwordHash`, so it passes an empty `currentPassword` and gets its FIRST
password; the response says `firstPassword: true`. An account that already has one still has
to send the current password, and a wrong or empty one is a 401, so a stolen session can
never *replace* a credential, only fill a slot that was empty anyway.

Without that first branch, "I signed in with a link and now I want a password" had no answer
at all: the account was asked for a credential it had never had, and told the one it invented
was incorrect. The password-RESET flow was the only way through, which is a flow named for a
problem the user does not have.

Either way a password change retires every earlier session, the caller's own included (see
[Credential changes](#credential-changes)), so the result also carries a fresh `token`: switch
to it (`pramen.setToken(token)`) or the next request answers 401.

Deactivating or deleting a user **revokes their outstanding tokens immediately**: the
handlers write a KV denylist entry the Worker enforces. They also delete the user's magic links
(sign-in and invite, sent or not), so a link waiting in the inbox does not work again after a
reactivation. A `setUserRoles` change is
softer: it lands on the user's next `refreshSession` (or login). Both are covered in
[Sessions & revocation](#sessions-revocation).

**Custom table.** `createUserHandlers({ table })` points the same handlers at your own
`auth_users`-shaped table, e.g. one with an extra `department` column. Pair it with `authPolicies({ table, prefix, adminReadFields, adminWriteFields })`
to give the instance unique policy names and to expose/permit the extra columns:

```ts
const accounts = createUserHandlers({ table: "org_accounts" });
const policies = authPolicies({
  table: "org_accounts",
  prefix: "org",
  adminReadFields: ["username", "roles", "email", "active", "department", "createdAt"],
  adminWriteFields: ["roles", "email", "active", "department"],
});
```

The table must have a `username` PK (and, for `changeEmail`/`changePassword`,
`email`/`passwordHash` columns); extra columns are ignored by the built-ins and
managed by your own handlers. Nothing copies an extra column into the session token, so one
cannot grant tenant access (see [Tenancy](#tenancy)). The one exception to "ignored" is an
invite: `inviteColumns` lets `inviteUser` fill named extra columns in the INSERT that creates
the account (see [Magic link](#magic-link-passwordless)).

## Sessions & revocation

Tokens are **stateless**: roles and `active` are baked in at login, and the Worker does
no per-request database lookup. That is what keeps the core verify-only and reads
cheap, but it means a token outlives a change to the account behind it. pramen closes
that gap four ways, still with no session store.

The same verification and revocation apply to a session carried in a cookie by an app that
embeds pramen: see [Server-rendered apps and cookies](#server-rendered-apps-and-cookies).

### Silent refresh

**`refreshSession()`** (authenticated; in both `authHandlers` and
`createMagicLinkAuth`) re-reads `roles` and `active` for the caller and reissues a
token: `{ token, user }`, the same shape as `login`. It throws `401` if the account
is gone or deactivated, or the token predates its last credential change, so a refresh can
never launder a revoked session into a new, longer-lived one.

Refreshing at **~half the TTL** lets you keep `AUTH_SESSION_TTL_SECONDS` short without
ever logging the user out, which bounds how long a stale role can linger. It also
works in the granting direction: a new role applies **immediately**, with no re-login.
call it right after a subscription checkout or plan upgrade.

```ts
// after the purchase that granted the role
const { token } = await pramen.call("refreshSession");
pramen.setToken(token); // also reconnects the live socket under the new identity
```

### Hard revocation (denylist)

For a deactivation, deletion, or credential compromise, waiting out the TTL is not
good enough. `setUserActive(false)` and `deleteUser` write a **KV denylist** entry
(`authDenied:<username>`) that the Worker checks immediately after resolving identity:
before any handler, and before both the DO and D1 paths, so it covers HTTP and the
WebSocket upgrade alike. A denied token fails **closed** with `401` (it is *not*
downgraded to anonymous), so revocation takes effect on the **next request** rather
than the next login.

The entry carries an `expirationTtl` equal to the longest session TTL any configured factory
mints (`maxSessionTtlOf`), so it self-expires only once the last token that could have been
outstanding at revocation time has, and the denylist only ever holds recently-revoked users
and never grows unbounded.
Reactivating (`setUserActive(true)`) lifts the entry: the key is username-scoped, so a
stale entry would otherwise lock out even a fresh login.

The helpers are exported from `@pramen/server` so an app can revoke on its own signals
(a compromise report, a fraud check) without going through `createUserHandlers`:

```ts
import { denySession, allowSession, isSessionDenied } from "@pramen/server";

await denySession(ctx.kv, username, 3600); // block every token for this user, up to 1h
```

> KV is eventually consistent: a denylist write can take up to ~60s to become visible
> in every region, and the entry TTL is clamped to KV's 60s minimum. Treat it as a kill
> switch, not a transactional gate. Routine role changes belong on `refreshSession`.

### Revoking tokens issued before an instant (not-before)

The denylist blocks every token for a user, a fresh login included. A password reset or
"sign out everywhere" wants the narrower cut: tokens issued **before** the event stop
working, the one minted right after keeps working. That is a per-user not-before instant,
compared with the token's `iat`:

```ts
import { setSessionNotBefore, isIssuedBeforeNotBefore } from "@pramen/server";

await setSessionNotBefore(ctx.kv, username, Math.floor(Date.now() / 1000), 3600);
```

The Worker checks it right next to the denylist (HTTP, the WebSocket upgrade, both
stores) and answers `401` "session revoked" for a token whose `iat` is below the instant.
The same second is not "before", so a token issued in the reset's own second survives. A
token with no `iat` cannot prove it is newer, so while an instant is set it is refused.
Like the denylist entry, it self-expires at the TTL you pass (the session TTL).

### Signing out one session (jti)

The denylist and the not-before instant are per **user**: they end every session at once.
"Sign out on this device" or "kill the cookie that leaked" wants **one** token gone and the
user's other devices untouched. Every token `@pramen/auth` mints carries a random `jti`
(token id), and **`signOut()`** revokes the caller's own:

```ts
await pramen.call("signOut"); // → { revoked: true }
pramen.setToken(undefined);   // the client drops it either way
```

The handler writes one KV entry for that user's `jti` (keyed by a hash of both, so two users'
tokens never collide even if an issuer reuses ids), self-expiring at the token's own `exp`,
so the list only ever holds tokens that could still verify. Once the entry is visible (see
the KV note below: up to ~60 s), the Worker refuses the token (`401` "session revoked") on
HTTP, the WebSocket upgrade and both stores, and an open socket that carries it is closed
**4401** on its next frame or push. It is the
same check as the denylist (`isIdentityRevoked`), so every path that honours one honours the
other. The helpers are exported for an app's own flows (an admin "end this session" button,
a fraud signal):

```ts
import { revokeSessionToken, isTokenRevoked } from "@pramen/server";

// Returns false (writes nothing) for a token without a jti; exp undefined = permanent.
const revoked = await revokeSessionToken(ctx.kv, ctx.identity?.userId, ctx.identity?.jti, ctx.identity?.exp);
```

What it does **not** do:

- **Tokens without a `jti`** (minted before pramen added the claim, or an external IdP's
  token without one) cannot be revoked on their own and stay valid to their `exp`.
  `signOut` answers `{ revoked: false }` for them rather than failing.
- **`refreshSession` does not revoke the token it replaces.** The new token has a new
  `jti`; the old one lives to its own `exp`, as before. Revoking it would break tabs that
  share a token, lock a user out when a refresh response is lost, and close every open
  socket on each refresh. So `signOut` ends exactly the token it is called with, not
  earlier, unexpired tokens of the same login. A session that was stolen **and** refreshed
  from needs the not-before cut (sign out everywhere) instead.
- **A token with a `jti` but no `exp`** (only an external issuer mints one) is revoked
  **permanently**: it would never expire, so neither does its entry.
- **CMS preview links** carry the minter's user and `iat`, not the `jti`, so signing out does
  not void a preview link already handed out (the denylist and not-before still do).
- KV is eventually consistent: like the denylist, a signed-out token can keep working for up
  to ~60 s, in every region **including the one that served `signOut`** (an edge may have
  cached a "not revoked" read). The client should drop the token itself; the entry is the
  backstop for copies it does not control. The TTL is clamped to KV's 60 s minimum.

Each authenticated request (and each socket frame) makes one more KV read for this, in
parallel with the denylist and not-before reads, so it adds no latency in series.

### Credential changes

A password reset or change, and a deletion, retire every session issued **before** them while
leaving later ones alone, which the denylist cannot do (it blocks a fresh login too). The
handler stamps `auth_users.credentialsChangedAt` (epoch seconds), which `refreshSession`
checks against the token's `iat`, and writes a per-user KV notBefore entry
(`setSessionNotBefore`) that the Worker checks next to the denylist. So a session stolen before
the owner reset their password stops working at the next request and can never be refreshed.
`iat` has one-second resolution: a token minted in the same second as the change survives it.
A token without `iat` is refused by `refreshSession`. Custom users tables need the
`credentialsChangedAt` column too (it is part of the `authSchema.auth_users` shape).

### Live connections

A WebSocket verifies its token **once, at upgrade**, and the identity is then fixed for
the life of the socket, so a long-lived or hibernating connection could otherwise
outlive its TTL indefinitely. The DO therefore re-checks the token's `exp`, the denylist,
the not-before instant and the token's own `jti` on every message and before every push: an expired or revoked
socket receives an `unauthorized` error frame, is closed with **4401**, and stops
receiving subscription pushes. The client should re-authenticate and reconnect
(`@pramen/client`'s `setToken` does this for you). See [Live Queries](/docs/live-queries).

## Server-rendered apps and cookies

An app that shares the Worker with pramen (an Astro SSR site that exports `PramenDO` and calls
`callPrivileged`, say) often has to guard its own HTML pages and images, which a browser
requests by navigation: no script runs to add an `Authorization` header, so the session has to
travel in a cookie. Authenticate those requests with the function the Worker itself uses, never
a copy:

```ts
import { authenticateRequest, isSameOrigin, sessionCookie, clearSessionCookie, DEFAULT_SESSION_COOKIE } from "@pramen/server/worker";

const auth = await authenticateRequest(request, env, { cookie: DEFAULT_SESSION_COOKIE });
// auth: { identity, rejected, revoked, via: "bearer" | "cookie" | null, reason? }
if (auth.revoked || auth.reason === "invalid") {
  // the session is over: say so, and drop the dead cookie, but only if the COOKIE was the
  // credential: a bad Authorization header says nothing about a working cookie session
  const headers = auth.via === "cookie" ? { "set-cookie": clearSessionCookie({ request, env }) } : undefined;
  return new Response("signed out", { status: 401, headers });
}
if (auth.reason === "cross_origin") return new Response("forbidden", { status: 403 }); // do NOT clear
if (!auth.identity) return redirectToSignIn();
```

`authenticateRequest(request, env, { cookie?, sameOriginOnly? })` is exactly the Worker's
verification: the strategy env selects (HS256 over `AUTH_SECRET`, or JWKS with
`AUTH_AUDIENCE`/`AUTH_ISSUER`, plus `AUTH_REQUIRE_EXP`), the same claim mapping (system `__`
roles are stripped, `iat`/`exp` and custom claims carried), and the same revocation check
(denylist and not-before). `identity` is null whenever `rejected` or `revoked` is set, so code
that reads only `identity` still fails closed. An `Authorization: Bearer` header wins over the
cookie, and a bearer that does not verify is rejected, not retried as the cookie. It throws
where the Worker refuses to serve (dev-only secrets on a non-local host, JWKS without audience
and issuer), so the app's pages cannot accept tokens its API would refuse. The error message
names the hostname and the offending settings: catch it, log it, and answer a generic `500`
instead of showing it. The Worker's own fetch goes through the same function, so the two cannot
drift. `request.url` must be the URL the browser used (what Cloudflare hands a Worker): the
origin check and the local-dev cookie rules below read it.

**CSRF.** A browser attaches a cookie by itself, so a cookie session needs proof the request
came from your own pages. On any method other than GET/HEAD/OPTIONS, and on a WebSocket
upgrade, a cookie counts only when the request is same-origin: `Sec-Fetch-Site: same-origin`, or
an `Origin` equal to the request's origin (for an upgrade, the `Origin`). Anything else is
`rejected` with `reason: "cross_origin"`. Answer that 403 and leave the cookie alone; clearing it
would let any site sign your users out. `sameOriginOnly: true` applies the check to every method,
for routes where a GET changes something. Keep GET handlers free of side effects: `SameSite=Lax`
still sends the cookie on a top-level navigation from another site (which is what makes a link
to a members-only page arrive signed in). `isSameOrigin(request)` is exported for your own
state-changing routes. Plain-http LAN dev (a phone on `http://192.168…`) is not a secure
context, so browsers send no `Sec-Fetch-Site` there; a POST still carries `Origin`, but anything
without it reads as cross-origin and is refused. That fails closed; test cookie flows on
`localhost` or https.

**Setting and clearing the cookie.** `sessionCookie(token, { request, env, name?, maxAge? })` returns
a `Set-Cookie` value: `HttpOnly` (no script can read it), `Secure`, `Path=/`, `SameSite=Lax`,
named `__Host-pramen` by default (the `__Host-` prefix stops a sibling subdomain from planting or
shadowing it). `Max-Age` defaults to the token's remaining lifetime, so the cookie never outlives
the session. On plain http to a local host it drops `Secure` and the `__Host-` prefix, which a
browser would refuse there. "Local" means what it means for the deployment guard: a loopback
host, and a private-network one (`10.x`, `192.168.x`, `*.local`…) only with
`PRAMEN_DEV_ALLOW_LAN=true`. That is why `env` is required: `authenticateRequest` reads the
cookie with the env it is given, and a setter judging without it would name the cookie
differently on a LAN dev host. On any other host it keeps both, so plain-http production gets no
session rather than one sent in the clear. The name therefore depends on the request:
`clearSessionCookie({ request, env })` and `sessionCookieName(name, request, env)` resolve it the
same way, and `authenticateRequest` reads it the same way. A non-finite `maxAge` (say
`Number(env.UNSET)`) throws rather than printing `Max-Age=NaN`, which browsers ignore.

Keep a `__Host-` name if you pick your own. When a request carries two cookies of the same name,
the first one wins, and only the `__Host-` prefix guarantees it is yours: a browser refuses a
`__Host-` cookie with a `Domain` or a `Path` other than `/`. Under a plain name a sibling
subdomain can set the same name with `Domain=<your parent domain>` and a longer `Path`, which the
browser sends first, signing your user in as the attacker.

The route that sets the cookie is yours (the Worker never sets one on `login`). Guard it like
any state change, and verify the token before storing it:

```ts
// POST /session  { token }  (from login, a magic link, the OIDC fragment…)
if (!isSameOrigin(request)) return new Response("forbidden", { status: 403 }); // no login CSRF
const { token } = await request.json();
const auth = await authenticateRequest(new Request(request.url, { headers: { authorization: `Bearer ${token}` } }), env);
if (!auth.identity) return new Response("invalid session", { status: 401 });
return new Response(null, { status: 204, headers: { "set-cookie": sessionCookie(token, { request, env }) } });
```

**Refreshing a cookie session.** `callPrivileged` cannot do it: its synthetic identity has no
`iat`, and `refreshSession` refuses a token that cannot prove it postdates the account's last
credential change. Call the Worker's own fetch in-process instead, with the cookie's token as a
Bearer, on the incoming request's origin (a made-up host would trip the dev-secret guard
locally), and store the new token. Send no `X-Pramen-Tenant`: `refreshSession` re-reads the
user from the users table of the tenant it runs on, and a `@pramen/auth` session is minted on
`main` (an anonymous caller may reach no other tenant, so that is where login happens). Pointing
the refresh at another tenant would look the user up in THAT tenant's table: a 401, or the roles
of a same-named user there:

```ts
const pramen = createPramen(app); // the same instance whose PramenDO you export
const res = await pramen.fetch(
  new Request(new URL("/rpc/refreshSession", request.url), {
    method: "POST",
    headers: { authorization: `Bearer ${tokenFromCookie}`, "content-type": "application/json" },
    body: "{}",
  }),
  env,
  ctx,
);
const body = await res.json();
if (body.ok) headers.append("set-cookie", sessionCookie(body.result.token, { request, env }));
```

This is an in-process call: nothing needs to route `/rpc` to pramen publicly. It runs the
ordinary `/rpc` path with the user's real identity, so refresh still refuses a deactivated
account or a token older than a password reset. Refresh at about half the TTL, as for a bearer
client.

### Cookie sessions on /rpc and /live (`AUTH_COOKIE`)

By default a browser client holds its token in script (and `/live` carries it in `?token=`,
where it can end up in logs). Set `AUTH_COOKIE` to a cookie name (`__Host-pramen`, the
`sessionCookie` default) and the Worker also accepts the session from that cookie on `/rpc` and
`/live`. The token then lives in an `HttpOnly` cookie no script can read, so an XSS bug cannot
carry it away (it can still act as the user while the page is open).

- **Same-origin only, on every method.** The cookie counts only when the request comes from the
  Worker's own origin (`Sec-Fetch-Site: same-origin`, or a matching `Origin`). That holds for
  GET too, since a GET to `/rpc` reaches a handler and a top-level navigation from another site
  carries a `SameSite=Lax` cookie. A cookie on any other request is refused with `403`
  (`forbidden`) and left in place.
- **WebSocket upgrades** use the cookie only with an `Origin` equal to the Worker's. With any
  other `Origin` (`null` included) the cookie is **ignored** and the socket continues anonymous:
  a browser sends the host's cookies on every upgrade, whichever page opened it, so a token-less
  cross-origin live client, or another `localhost` port sharing the host's cookies, must not be
  shut out for a cookie it never meant to use. It is not closed `4401` either, because that
  means "your session is over" and a client redirecting to sign-in on it would loop. Behind a dev
  proxy that keeps the page's `Origin` (e.g. Vite on `:5173` forwarding `/live` to `:8787`), the
  socket is therefore anonymous: have the proxy rewrite `Origin` to the Worker's
  (`changeOrigin`), or serve the page from the Worker's origin.
- **CORS never allows credentials.** `access-control-allow-credentials` is never sent, under
  `CORS_ORIGINS=*` or an allowlist alike, and a cross-origin request carrying the cookie is
  refused (`Origin: null` and an `http`/`https` or port mismatch count as cross-origin). A
  cross-origin client keeps using a bearer token.
- **`/rpc` and `/live` only.** Every other path (`/tenants`, `/admin/*`) authenticates by bearer
  token alone and never reads the cookie, so opening one from the address bar while signed in
  gets the ordinary answer, not a cross-origin refusal.
- **A bearer token still wins** when both are sent.
- **An unusable cookie** (expired, forged, revoked) is answered `401` with a `Set-Cookie` that
  clears it, because script cannot delete an `HttpOnly` cookie. Without that, every later call,
  a sign-in included, would be refused again. On `/live` the upgrade is accepted and closed
  `4401`, and the clearing `Set-Cookie` rides the handshake; the close reason then ends in
  ` (cookie cleared)`, which tells `@pramen/client` the session is over (see
  [Clients](/docs/client#cookie-sessions)).
- **A handler that replaces the caller's session moves the cookie.** `changePassword` retires
  every older token of the user, the cookie's included, and returns a fresh one; `refreshSession`
  returns a fresh one too. On a call the cookie authenticated, the Worker re-sets the cookie to
  the returned `token`, so the user stays signed in. It does so only for handlers declared with
  `issuesSession: true` (both of those are), only when the token verifies as a session of the
  same user, and never on an anonymous call: signing in still goes through your own route. The
  response also carries `x-pramen-session-rotated: 1`, which `@pramen/client` uses to move its
  live socket onto the new cookie. The token is still in the response body. One race remains:
  after `changePassword`, a request that was already in flight with the old cookie is answered as
  revoked, and its clearing `Set-Cookie` can land after the rotation and sign the user out.
- **The name must be a valid cookie name** on every host, **and start with `__Host-`** on a
  deployed host, or the Worker refuses to serve (`500`, logged once, like the other deployment
  checks). Without the prefix a sibling subdomain
  could set a cookie of the same name for the parent domain: sign the user in as someone else,
  shadow their session, or overwrite it to sign them out.

The Worker never sets the cookie: your sign-in flow does, with `sessionCookie` from an app route
(see the recipe above), and signs out with `clearSessionCookie`. On plain-http localhost the
cookie is named without its `__Host-` prefix (`pramen`), and the Worker reads it under that name.
Browsers do not scope cookies by port, so every `localhost` app setting a `pramen` cookie shares
it; that is why the example's local env leaves `AUTH_COOKIE` unset (put it in `.dev.vars` to try
the cookie transport).
`@pramen/client` needs no token in this mode (see [Clients](/docs/client#cookie-sessions)).

## Tenancy

Each tenant is a Durable Object addressed by the `X-Pramen-Tenant` header (default
`main`). Durable Objects can't be enumerated, so a tenant's name is recorded in a KV
registry on its first touch; admins can list them at `GET /tenants`.

Before reaching the DO, the Worker **authorizes the tenant** against the caller
(`authorizeTenant` in `src/auth.ts`): by default admins may access any tenant, and
everyone else only the tenants listed in their `tenants` claim. `@pramen/auth` never puts a
`tenants` claim in the sessions it mints (login, magic link, OIDC, refresh), so with the
built-in login a non-admin reaches `main` only; a `tenants` claim has to come from a token you
sign yourself or from your IdP (verify-only, `JWKS_URL`). Customize this for your tenancy model
(e.g. `tenant === identity.org`).

## Point-in-time recovery

SQLite-backed DOs have 30-day point-in-time recovery. An admin can restore a tenant
to a past moment:

```bash
curl -s -X POST http://localhost:8787/admin/recover \
  -H "authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"tenant":"acme","timestamp":1718000000000}'
```

> PITR is platform-only, unavailable in local dev (returns 501). pramen arms the
> restore and returns an `undo` bookmark; it completes on the DO's next restart.
