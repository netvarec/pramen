# Changelog

All notable changes to the `@pramen/*` packages are recorded here. The ten packages
(`@pramen/server`, `@pramen/client`, `@pramen/react`, `@pramen/auth`, `@pramen/cms`,
`@pramen/cms-astro`, `@pramen/cms-editor`, `@pramen/admin`, `@pramen/analytics`,
`@pramen/cms-theme-gs`) publish in lockstep under one shared version.

> **Gap in this file:** entries between 0.0.15 and 0.0.51 were not recorded. The `git log`
> is the record for that range; this file resumes at 0.0.52 rather than reconstructing it.

The format is based on [Keep a Changelog](https://keepachangelog.com/). This project is
**pre-1.0 and under active development**: 0.0.x releases may include breaking changes, and
there are no backward-compatibility guarantees yet.

## [Unreleased]

### Added

- **`authenticateRequest` and session cookie helpers (`@pramen/server/worker`).** An app sharing
  the Worker (an SSR site guarding its pages and images by cookie) can authenticate a request
  exactly as `/rpc` does: `authenticateRequest(request, env, { cookie?, sameOriginOnly? })` →
  `{ identity, rejected, revoked, via, reason? }`, with the env-selected strategy (HS256/JWKS,
  aud/iss/requireExp), system-role stripping and the denylist/not-before check. A cookie on an
  unsafe method or a WebSocket upgrade must be same-origin (`reason: "cross_origin"` otherwise).
  It throws where the Worker refuses to serve, and when a verified token arrives without a `KV`
  binding (revocation can't be checked). `sessionCookie(token, { request, env })` /
  `clearSessionCookie({ request, env })` (`env` required, so the name always matches what
  `authenticateRequest` reads under `PRAMEN_DEV_ALLOW_LAN`; a non-JWT value or a non-finite
  `maxAge` throws) build `__Host-pramen` (HttpOnly, Secure, Path=/,
  SameSite=Lax, Max-Age from the token's `exp`), without `Secure` and the prefix on plain-http
  local dev. `makeWorker` now authenticates through the same function, so the two cannot drift.
  The Durable Object detects a WebSocket upgrade with the same case-insensitive
  `isWebSocketUpgrade`. Docs: refreshing a cookie session goes through the Worker's fetch
  in-process (on `main`, where the session was minted), since `callPrivileged`'s identity cannot `refreshSession`.

- **Opt-in cookie transport on `/rpc` and `/live` (`@pramen/server`, `@pramen/client`).** Set
  `AUTH_COOKIE=__Host-pramen` and the Worker accepts the session from that HttpOnly cookie, so a
  browser client keeps no token in script and `/live` needs no `?token=`. The cookie counts only
  on a same-origin request, on every method: a cross-origin HTTP request with it is 403, and on a
  WebSocket upgrade with a foreign `Origin` the cookie is ignored (the socket is anonymous). CORS
  never sends `access-control-allow-credentials`; a bearer token still wins; an expired or revoked
  cookie is answered 401 (a socket: closed 4401) with a `Set-Cookie` clearing it. On a deployed
  host `AUTH_COOKIE` must be a `__Host-` name, and on every host a valid cookie name, or the
  Worker refuses to serve. The cookie is read on `/rpc` and `/live` only (`/tenants` and
  `/admin/*` stay bearer-only). A handler declared `issuesSession: true` (`refreshSession`,
  `changePassword`) re-sets the cookie to the token it returns, for the same user, on a call the
  cookie authenticated: otherwise changePassword signed a cookie user out.
  `@pramen/client` now always sends `credentials: "same-origin"` on `call()`, overriding a
  `fetchImpl` wrapper that sets `credentials: "include"`; with the new `cookieSession: true` it
  calls `onUnauthorized` for a refused cookie too. A rotating answer (`x-pramen-session-rotated`)
  reconnects the socket under the new cookie; a `cookieSession` socket closed `4401` reconnects
  only after such a rotation, else it is final (never a silent anonymous socket). A client
  without `cookieSession` holding a stale cookie reconnects anonymously once it is cleared.
  `setToken(undefined)` reconnects after a cookie sign-in. The example's local env does NOT set
  `AUTH_COOKIE` (localhost cookies are shared across ports); the e2e run passes it.

- **Invite-only magic links: `createMagicLinkAuth({ signup: false })` (`@pramen/auth`).**
  `requestMagicLink` records and sends nothing unless an active account already exists under
  the address (still answering `{ ok: true }`), the send task checks again right before it
  mints, and `loginWithMagicLink` never creates an account (a link whose row is gone gets the
  same `invalid or expired link` 401, and so does a valid link for a deactivated account, so
  the refusal never confirms one exists). Accounts come from `inviteUser`. A non-boolean
  `signup` (say the string `"false"` from config) throws at construction instead of reading as
  "signup allowed". Default `true`: nothing changes. `defaultRoles: []` already denied an unknown address access; this also stops the app
  mailing arbitrary addresses and leaves no empty rows.
- **Invites are their own kind of magic link (`@pramen/auth`).** `auth_magic_links` gains a
  nullable `purpose` column (NULL = sign-in, `"invite"`; added by the boot migration). A
  `requestMagicLink` no longer deletes a pending invite (it replaces only the earlier sign-in
  link, and a pending invite does not hold it back in the cooldown); redeeming either link
  retires the other. **`inviteTtlSeconds`** (default `linkTtlSeconds`) sets the invite's own
  lifetime; before, the send task stamped the 15-minute sign-in TTL on it. **`sendEmail`
  receives `purpose: "login" | "invite"`** (the type `MagicLinkPurpose`).
- **`inviteColumns` + `inviteUser({ columns })` (`@pramen/auth`).** Extra users-table columns
  named in the factory config are written in the same INSERT that creates the invited account,
  so an app value (the person the account belongs to) is never missing and a NOT NULL extra
  column can be filled. Listing columns requires `schema`: names are checked at construction
  (plain identifiers, none of `USERS_TABLE_COLUMNS`, columns the table has, no json/fileRef
  column), and each value against its column's type (a uuid must parse, a bool is a boolean or
  0/1, an int an integer), because the INSERT is raw and skips the ORM's checks; an unknown key
  or a wrong value is a 400 before any write. A `generated()` column is minted by the INSERT. Names are compared case-insensitively (as SQLite
  does) and `__proto__`/`constructor`/`prototype` are refused. With `schema`, a NOT NULL extra
  column without a default must be listed, and an invite without its value is a 400. A
  re-invite with `columns` is a 400 instead of dropping them. `inviteTtlSeconds` and
  `linkTtlSeconds` must be more than 0 and at most 30 days.
- **Re-inviting an account that already signed in sends a sign-in link (`@pramen/auth`).** An
  account with a password or a verified email gets `purpose: "login"` with `linkTtlSeconds`;
  only an account still to be onboarded gets the (days-long) invite lifetime.
- **A custom users table must make `username` its primary key or unique (`@pramen/auth`).**
  `assertUsersTableShape` (the `schema` check) refuses one that doesn't; the invite's
  `ON CONFLICT (username)` needs the constraint.

- **Per-session revocation: `signOut` and `jti` (`@pramen/auth`, `@pramen/server`).** Every
  token `signToken` mints carries a random `jti`, carried on `Identity`. The new authenticated
  **`signOut`** handler (in `authHandlers` and `createMagicLinkAuth`) revokes the caller's own
  token until its `exp`, while the user's other sessions keep working: "sign out this device"
  or "kill the leaked cookie" no longer means signing out everywhere or waiting for the TTL. The
  check lives in `isIdentityRevoked`, so the Worker (HTTP, the WebSocket upgrade, both stores)
  and an open socket (per frame and per push) all refuse a signed-out token. New helpers
  `revokeSessionToken(kv, sub, jti, untilExp?)` and `isTokenRevoked(kv, sub, jti)` from
  `@pramen/server`; the KV key is a SHA-256 of (sub, jti), so an issuer's short or predictable
  `jti` cannot collide across users. Tokens without a `jti` stay valid (`signOut` answers
  `{ revoked: false }`); an exp-less token with one is revoked permanently; `refreshSession`
  mints a new `jti` and does not revoke the old token. **Cost:** one more KV read per
  authenticated request, per socket frame and per broadcast lookup, in parallel with the
  existing denylist and not-before reads (no added latency, but ~+50% KV reads, which a chatty
  socket feels most). KV propagation: a signed-out token can keep working for up to ~60 s.

- **The GS library summary (`@pramen/cms-theme-gs`).** The theme fills `slots.mediaOverview`
  with GS Library's six tiles: the library's size (only from the server's counts), the newest
  file of each kind in podoba's `LibrarySummaryCard`, and "Recently added". **`gsAdmin` changes**
  to show it: `mediaFilters` is no longer hidden (the summary is the kind control's first entry;
  the sort and tag menus come back over a kind's grid) and `mediaKinds: "tabs"` is set.
- **The GS type overview (`@pramen/cms-theme-gs`).** The theme fills `slots.typeOverview`: a
  content type's first tab shows the dashboard's tiles scoped to that type, the whole list and a
  new entry (a real link with the create intent) side by side, then a tile per status tab the
  server filters by. In words, since the slot is handed no counts. `TypeOverviewProps` gains
  `createHref` (`@pramen/cms-editor`), the list with New page, present only for a caller who may
  author, so a reviewer-only session is not offered a create it would be refused.
- **The GS create menu (`@pramen/cms-theme-gs`).** The theme fills `slots.createMenu` with
  podoba's `CreateMenuDialog`: a card per destination, site content first, then quick actions.
  Every CTA pill (list headers, Media, the dashboard) opens it on a long press or Shift+F10, and
  a header with no action of its own gets a "Create" button for it. Without destinations the
  editor hands no `openCreateMenu`, and nothing changes.
- **The GS upload dialog (`@pramen/cms-theme-gs`).** The theme fills `slots.mediaUpload` with
  podoba's `SettingsDialogSurface`: the chosen files with their size and state, uploaded one
  after another once confirmed, a failed file kept with the server's message and a retry, and a
  drop zone when opened with no files. Uploads on Media and in a media field's picker now ask
  first under the theme.
- **Media library views (`@pramen/cms-editor`; docs/decisions/0001, X2).** The view is in the
  URL (`?view=overview|all|<kind>`), so a reload keeps it. `slots.mediaOverview` (default
  `null`) is a first view before a kind is chosen, handed `recent`, `count` (with the server's
  `counts`), `url`, `onKind`, `onOpen` and a `revision`; when present it is the first entry of
  the kind control and the default view. Runtime config `mediaKinds: "tabs"` draws the kind
  control as podoba `SectionTabs` instead of chips. `hideControls: ["mediaFilters"]` still
  leaves the plain grid. Without the slot and the option, nothing changes.
- **`section` on `adminPage()` and `adminPanel()` (`@pramen/cms`; docs/decisions/0001, X5).**
  `section: { contentType: "page" }` declares that a custom screen also appears as a tab under
  that content type's page list. Validated at boot (exactly one known parent key, a slug of the
  shape a content type's slug has, checked as written) and returned by `listAdminPages`. Server half only: the editor renders it in a
  follow-up, and until then nothing changes on screen.
- **`slots.typeOverview` (`@pramen/cms-editor`; docs/decisions/0001, X5).** A first tab under
  a content type's page list, before the status tabs and the sections. Export `TypeOverview`
  (default `null`: nothing changes). When present it is the default view of `/types/:slug`,
  and "All" moves to `?status=all`.
- **Sections under a content type's list (`@pramen/cms-editor`; docs/decisions/0001, X5).** A
  screen declaring `section: { contentType }` is a tab after the status tabs at
  `/types/:slug?section=<slug>`, under the list's own header. `/apps/:slug` redirects there, and
  the screen leaves the main nav, but only while that list is rendered (split by type, no
  `hidePages`, the type exists); otherwise nothing changes. While it is a section,
  `NavContext.sections` has no `app:<slug>` entry for it, so a `transformNav` or a
  `requiresNav` naming one sees it only when the parent list is not rendered.
- **`MediaSource.frame` (`@pramen/cms-editor`; docs/decisions/0001, X4).** `"own"` renders a
  media source's `Browser` on the Media screen without the editor's dialog, for a source with its
  own surface; it then owns closing and calls `onCancel`. A throwing own-frame source shows its
  error in the editor's dialog. Default `"editor"`, unchanged. The field picker's tab is
  unchanged.
- **`slots.mediaFile` (`@pramen/cms-editor`; docs/decisions/0001, X1).** One media file's whole
  detail as a slot, handed the record and only the actions the caller may use (`saveAlt`,
  `trash`, `download`, `tags`), each rejecting with a `SlotError`. Its default is the editor's
  own detail, moved out of `components.tsx`, which composes the `mediaDetail` frame; setting both
  slots is a build error. `@pramen/cms-theme-gs` keeps its frame, and steps it aside when a
  project brings its own `mediaFile`. A reviewer-only session no longer sees Save and Delete on
  a file. `Media.file.filename` is typed `string | null`, as the server stores it.
- **`countMedia({ kind? })` and `countPages({ contentType?, status? })` (`@pramen/cms`;
  docs/decisions/0001, X2).** How many files or pages the matching list holds, as one aggregate
  under the caller's read scope (so the trash is never counted), with the same filter as
  `listMedia` / `listPages`, so a number always matches the list it labels. Paging a list to
  count it stopped at its cap. Viewer-gated like the lists. An unknown `kind` is a 400 rather
  than a count of everything. Declared as `listCmsCapabilities().counts`.
- **`slots.mediaUpload` (`@pramen/cms-editor`; docs/decisions/0001, X3).** What happens between
  choosing files and their being in the library (a confirmation, a queue with retry), on the
  Media screen and in a media field's picker. Export `MediaUpload`, a component or `null` (the
  default: upload at once, as before). It is handed a retry-safe `upload(file, { signal,
  onProgress })`: a retry after the bytes landed only registers them again, a retry after
  registration returns the same row.
- **`createMedia` answers a repeated registration (`@pramen/cms`).** Registering a blob that
  already has a row returns that row (`existing: true`) when the caller can read it and it is
  not in the trash; otherwise it is a 409 (was a 400). That holds for two registrations that
  overlap too: the second one's insert fails on `fileKey`'s unique index and gets the same
  answer.

### Fixed

- **A sent magic link no longer survives deactivation or deletion (`@pramen/auth`).**
  `setUserActive(false)` and `deleteUser` delete the user's magic links (invites included) and
  password-reset tokens, and
  `loginWithMagicLink` refuses a link requested before the account's `credentialsChangedAt`.
  Before, a link already in the inbox signed in again once the account was reactivated (or a
  deleted account's tombstone revived), which long-lived invites made a real window.
- **Two first invites for one address no longer 500 on D1 (`@pramen/auth`).** The loser of the
  race answers `created: false` and still sends its invite, after the same checks as any
  existing account, provided the `columns` it supplied match the winning row (else a 400). If
  the winning row is gone again by the re-read, it answers 409 and sends nothing.
- **`setUserActive(false)` writes the KV denylist after its DB writes (`@pramen/auth`),** so a
  failing magic-link DELETE that rolls the deactivation back (DO) no longer leaves an active
  user locked out. On D1, where the deactivation has already committed, such a failure still
  writes the denylist before it propagates.
- **A legacy send task (raw token, no `requestId`) reports the purpose its row records**
  (`@pramen/auth`), so an invite queued before the upgrade is not worded as a sign-in link.

- **A JWKS key fetch can no longer wedge an isolate (`@pramen/server`).** `JwksStrategy` is
  shared isolate-wide, and a key fetch started by a request whose client disconnected never
  settles (#51). Other requests now wait for it at most `JWKS_FETCH_STALE_MS` (10 s) and then
  fetch the keys themselves; before, every later JWKS verification in the isolate hung until a
  redeploy. Covers the OIDC ID-token verifier too.
- **A media overview follows uploads and the server's counts (`@pramen/cms-editor`).** Closing
  the `mediaUpload` slot now bumps `revision` (it only reloaded the grid), and the overview is
  remounted when `count` arrives with the capabilities, so a direct load of Media shows numbers.
- **One media row per stored file is now a database guarantee (`@pramen/cms`).** `cms_media`
  gains `fileKey`, the storage key projected out of `file`, under a unique index. `createMedia`
  checked for a duplicate and then inserted; on D1 those are two statements, so two
  registrations of the same upload that overlapped (a retry while the first was still running)
  could both pass the check and leave two rows on one object, and purging either deleted the
  other's bytes. The second insert now fails on the index and is answered like any repeated
  registration: the existing row (`existing: true`) when the caller can read it, else a 409. A new `cmsMigrations` entry (`cms:2026-11-28-media-file-key`) fills the column for
  existing rows: where a store already holds such a pair, only the oldest row gets the key and
  the others stay NULL, so the backfill cannot fail the boot, and logs how many it left.
  Purging either row of such a leftover pair still deletes the shared file, as before.

### Changed

- **A revoked bearer token on a `/live` upgrade is closed `4401`** instead of answered with a JSON
  `401` the browser cannot read: `@pramen/client` retried that until `connection_failed` and never
  called `onUnauthorized`. Same answer as an invalid token, and as a revoked cookie.

- **A deactivated account is sent no magic link (`@pramen/auth`).** `requestMagicLink` records
  nothing for it, and the send task drops a request whose account was deactivated or deleted
  after it was made (login refused such a link anyway). The same goes for a row the address
  owner could not take over (a password signup named after the address that never confirmed it):
  before, anyone could `signup({ username: victim })` and then have the app mail the victim
  links login would refuse, which in invite-only mode also counted as an invitation. An
  old-format send task (`{ email, token }`, still in an outbox from before #73) is re-checked
  the same way. `setUserActive(false)` and `deleteUser` delete the account's magic links and
  password-reset tokens, so a link mailed before the deactivation no longer works again after a
  reactivation inside its TTL (for magic links a later request used to revoke it, and for an
  inactive account a request now records nothing; a reset link always survived a
  deactivate/reactivate cycle and could set a new password). Verify tokens are kept: they only
  confirm the address the row already holds. `inviteUser` on a deactivated or
  deleted account is now a 400 instead of `{ ok: true }` for an email that would never go out.

- **The open page lights its content type in the nav (`@pramen/cms-editor`).** On a deployment
  split by content type, `/pages/:id` used to light nothing; it now lights `type:<slug>` once the
  page has loaded. `NavContext.active` holds that key, which a `transformNav` hook and an
  account-menu row's `visible` see. Visible side effect: the chrome's breadcrumb on an open page
  gains its section half there ("News › Page title", the section a way back to its list), as
  every other detail screen already had.

- **The editor's nav entries and brand are real links (`@pramen/cms-editor`).** Both chromes
  (and the topbar's phone dialog) render route entries and the brand as `<a href>`, so
  middle-click and "open in new tab" work; a plain click still routes through the
  unsaved-changes guard. Entries folded into a topbar section menu stay menu items. A theme's
  `transformNav` entry that names no route gets an inert `#` and a console error instead of
  breaking the layout. Upload and media-source actions are disabled for a session without
  `canEdit`; saving alt text under an active search reloads the library.
- **`admin.topbar: { crumb: false }` (`@pramen/cms-astro`, `@pramen/cms-editor`)** drops the
  record's name beside the brand in the topbar layout. Default unchanged.

- **A cold isolate on an unchanged store boots with one read (`@pramen/server`, `@pramen/cms`;
  #100).** The D1 boot and a DO's first fetch now keep a **boot fingerprint** in `_pramen_meta`
  (SHA-256 of the schema, the declared data-migration ids, the outbox DDL and each bootstrap
  reconciler's `fingerprint`) and skip migrate, the ledger, the outbox DDL and the reconcilers
  while it and `schema_hash` match. A CMS app went from 41 sequential D1 statements (5 writes)
  per cold isolate to 1: about 600 ms less latency and 20–30 ms less CPU on the first request of
  every isolate in production. A full boot claims the key first (`pending:<fingerprint>:<uuid>`), so a
  concurrent boot of other code cannot be vouched for, and records only when it converged fully.
  `BootstrapFn` gains an optional `fingerprint` and `BootstrapContext` a `markIncomplete`;
  `cmsBootstrap` declares one and reports a failed definition through it (not a throw, which
  would roll back the converged ones on a DO). `fingerprintOf` (canonical JSON) is exported for
  app reconcilers. New env flag `PRAMEN_FULL_BOOT=true` forces the full boot. The trade: the
  fingerprint does not see hand edits to data or the migration ledger; force a full boot after
  one, and after rolling back across this release and forward again.

### Removed

- `authenticate` and `resolveIdentity` (`packages/server/src/auth.ts`, not exported from the
  package): superseded by `authenticateRequest` / `verifySession`.

### Added

- **Archive and delete a page from the editor (`@pramen/cms`, `@pramen/cms-editor`).** New
  `archivePage` mutation (editor-gated like `unpublishPage`): takes the page off the site,
  files it as `archived` (the state a scheduled takedown ends in), cancels pending schedules and
  writes an `archive` audit row; publishing brings it back. The page toolbar's overflow menu now
  ends with **Archive** and **Delete** (the existing soft `deletePage`) from every state, both
  behind a confirmation; after a delete the editor returns to the list. An archived page offers
  Delete but not Archive again.

- **`account` option: which account forms the editor offers (`@pramen/cms`,
  `@pramen/cms-editor`; #81).** `createCmsHandlers({ account: { changeEmail?, changePassword?,
  managedBy?: { name, url? } } })` is declared in `listCmsCapabilities().account`, and the
  editor's Settings screen draws only the forms that are on. With `managedBy` it says where the
  account is managed, with a link. A provider-only deployment (`createOidcAuth`) refuses both
  forms, and the editor used to draw them anyway, so every save there failed. Default (and an
  older server) is both forms, as before. `managedBy.url` must be an http(s) URL or
  `createCmsHandlers` throws. Settings now waits for the capability probe before drawing either
  form, so they do not flash and vanish.
- **`mediaSources` slot (`@pramen/cms-editor`).** Where files can come from besides an upload:
  a module exporting `mediaSources: readonly MediaSource[]`, contracts `MediaSource`
  (`{ id, label, Browser }`) and `MediaSourceProps` (`call`, `mode: "pick" | "library"`,
  `onDone(mediaId)`, `onCancel()`) in `@pramen/cms-editor/slots`. The deployment's own handlers
  list the external store and import a file (a normal `cms_media` row); the editor puts each
  source beside the library as a tab in a media field's picker, where `onDone` picks the id like
  a tile, and beside Upload on the Media screen as a `Button` that opens the browser in a dialog,
  where `onDone` closes it and reloads the library. The buttons are direct children of the page
  header like Upload, so a `pageHeader` slot receives them in `children`. The browser renders
  inside an error boundary. New catalog keys `picker.media.library` and `picker.media.sources`
  (English and Czech). Empty or absent is unchanged: no tabs, no extra actions. The default page
  header now groups its actions into one cell when it is handed more than one. `@pramen/cms-theme-gs`
  leaves the slot to the deployment (`GS_UNTHEMED_SLOTS`) and passes a project's own module
  through `gsEditor({ slots })`; its upload hub lays several actions out in a row.
- **RP-Initiated Logout (`@pramen/auth`).** `createOidcAuth({ endSession: true })` lets
  signing out end the provider session too, so a silent sign-in page no longer signs the user
  straight back in. The success fragment then also carries `id_token=`, and `routes` gains
  `POST /auth/oidc/logout` (`logoutPath`): body `{ idToken }`, verified against the provider's
  JWKS, issuer and audience (expiry ignored, but the token must be issued within the session
  TTL plus 5 min) and served only to the app's own `Origin`, then sent to
  `end_session_endpoint` as `id_token_hint` server to server. Success is only
  `{ ok: true, provider: "signed_out" }`; everything else is `ok: false` with `error`
  (`forbidden_origin`, `invalid_token`, `stale_token`, `unsupported`, `provider_failed`,
  `server_error`). Off by default, and off is unchanged. `VerifyOptions.ignoreExpiry` (`@pramen/server`) is what lets that route accept an
  expired token; never use it to authenticate a request.
- **`signOutUrl` (`@pramen/cms-editor`, `@pramen/cms-astro`).** Where a deliberate sign-out
  sends the browser, next to `signInUrl`. The stored session is cleared first and the
  unsaved-changes guard still runs; expiry keeps going to `signInUrl`. Unset is unchanged.
- **OIDC profile (`@pramen/auth`).** Every OIDC sign-in stores what the provider says about
  the person in a new nullable `auth_users.profile` column (JSON), and `me` returns it as
  `profile` next to the identity (`null` when there is none; anonymous `me` is unchanged).
  The default is the standard `name` and `picture` claims (`defaultOidcProfile`, exported),
  with `picture` kept only as an absolute `https:` URL; `OidcOptions.mapProfile` replaces it.
  The provider is authoritative, so each sign-in overwrites the value and `null` clears it; a
  mapper that throws stores no profile instead of blocking the sign-in. The column is
  additive, so existing deployments gain it on the next migrate.
- **`account` slot (`@pramen/cms-editor`).** The avatar at the end of the chrome and the menu
  it opens are now a slot (`slots.account`, module exporting `AccountMenu`, contract
  `AccountMenuProps` in `@pramen/cms-editor/slots` together with `AccountIdentity`,
  `AccountProfile` and `AccountMenuRow`). Both chromes render it, the topbar's small-viewport
  menu included, and it is handed the theme, Settings, sign-out and the deployment's account
  rows. `me.profile` is parsed once where `me` arrives: `name` as a non-empty string and
  `picture` as an https URL, other mapped keys passed through. The default menu now shows the
  provider's picture and name when there are any. `@pramen/cms-theme-gs` fills the slot with
  GS's bar avatar (podoba's default size, the provider's picture).
- **Silent OIDC sign-in (`@pramen/auth`).** `/auth/oidc/start?prompt=none` forwards
  `prompt=none` to the provider, so a browser with a provider session is signed in without
  seeing a screen. When the provider answers with an OIDC error instead (`login_required`,
  `interaction_required`, `consent_required`, `account_selection_required`), the callback
  sends the browser to `successRedirect#error=<code>` with no token rather than to an error
  page, so an unattended attempt on page load falls back to the app's own sign-in. The state is
  consumed and the binder cookie checked on that path too; any other `prompt` value is refused.
  A silent attempt that fails on pramen's side after the provider said yes (deactivated
  account, unverified email, bad ID token, failed exchange) is handed back the same way, as
  `#error=account_deactivated` / `email_not_verified` / `invalid_token` / `server_error`; an
  unexpected provider code is handed back too and logged. The app must try silently once per
  visit (see `auth-and-tenancy.md`) or it loops.

- **`ctx.tasks.enqueue({ key })` (`@pramen/server`).** An idempotency key (stored in its own
  `dedupKey` column, scoped by kind); a repeat enqueue with the same key is an atomic no-op while the row is live or recently done
  (a dead-lettered row gives the key back, see below), for a task
  requested from callers that cannot coordinate, such as two isolates on D1. `createApp`'s
  `query`/`mutation` now also keep `requiresTasks`, which they dropped.
- **Outbox keys, precisely (`@pramen/server`).** A keyed repeat no longer wakes the drainer (`enqueueTask`
  reports whether it inserted), a key must be a non-empty string, and done rows are pruned an hour
  after they COMPLETED rather than after creation, so a key on a long-delayed task holds, and a
  dead-lettered row gives its key back (re-enqueueing replaces it).
- **Late events, outbox keys and bound lists.** Ingest flags a past day it receives an event for
  (`analytics_daily.dirty` + `dirtyToken`, additive columns), so events a queue delivers after the
  day was rolled are counted whatever their age, and a concurrent rollup cannot wipe the flag; an
  event for an already-pruned day is dropped rather than replacing its history. `keepDays` must
  exceed three. The rollup chain stops when nothing is pending, long catch-ups continue in
  follow-up tasks, and every list of days is bound in chunks (DO SQLite caps parameters).
  A store upgraded from an older version has its stranded unrolled days flagged once (`flagUnrolledDays`).
  `runAnalyticsRollup` accepts only `through` (up to today) and `maxDays`.
  `@pramen/server`: outbox idempotency keys live in a `dedupKey` column (added in place to an
  existing outbox table), scoped by kind as a pair so no delimiter can collide, and a task that
  replaces a dead-lettered one gets a fresh `meta.id`. `isQueueProducer` is exported.
- **`createAnalytics()` (`@pramen/analytics`)** returns `{ handlers, tasks, queues }` in one call, so the
  ingest handler and the rollup task that it queues cannot be configured apart. `keepDays` is
  validated when the tasks are built (finite, greater than 3: the last three days are recomputed).
- **`requiresTasks` on a handler (`@pramen/server`).** `mutation(fn, { requiresTasks: [...] })` declares
  the task kinds it enqueues; `createPramen` warns at boot when `app.tasks` lacks a handler.

- **`@pramen/analytics`: a chart, a server-side collector, and a rollup that schedules itself.**
  The dashboard's traffic series is now a chart (a new `chart` Block Kit block in
  `@pramen/cms` and `@pramen/cms-editor`: `bar` or `line`, inline SVG, theme colours,
  refused server-side past 400 points or on a non-finite value), with the exact numbers folded
  underneath. `recordView` / `analyticsMiddleware` record a pageview in the Worker that served
  the page, which adds country and device and counts visitors with a blocker or JavaScript off,
  and stamp the page with `pramen-view` so the beacon reports only engagement. It skips bots,
  prefetches, Do Not Track and shared-cacheable responses. `createEdgeSink` is the sink for a
  site on its own Worker. The daily rollup is now the `analytics.rollup` task (spread
  `createAnalyticsTasks()` into `app.tasks`): it re-queues itself for the next 00:10
  UTC (pruning raw events is opt-in via `keepDays`), and is started by the first ingested batch, so no cron needs wiring by hand.

- **Deleting a content type or a block type that nothing uses (`@pramen/cms`,
  `@pramen/cms-editor`).** A type authored by mistake, or one whose section a site dropped, had
  no way out of the store: the builders could create and edit but never remove, so the Types
  screen only ever grew. `deleteContentType({ id })` and `deleteBlockType({ id })` are
  editor-gated, enforce the caller's delete ACL, and refuse with a 409 rather than cascading:
  a code-managed type (remove the declaration and let bootstrap release it first), a content
  type that still has pages *including trash*, and a block type still used by blocks, by a
  content type's default blocks, or by a region allow-list. The builder shows **Delete type**
  when `listCmsCapabilities().typeDeletion` says the server has the handlers. Type relations
  gained `ON DELETE RESTRICT` and an index on block type ids through the ordinary schema
  migration, so a write that lands between the pre-check and the delete cannot leave content
  pointing at a type that is gone.

  The reference scan reads the content types and checks them in JS. `json_each` was the
  obvious way to write it and the wrong one: it is a table-valued function, and SQLite raises
  `malformed JSON` for the whole statement the moment ONE row will not parse, so a single
  legacy row holding `''` would have turned every block-type deletion in that deployment into
  a raw SQL 500. Guarding with `json_valid` does not reach the second `json_each` over
  `$.allowedTypes`, and a WHERE cannot stop a FROM-clause function from being evaluated.

- **Editor assets are chosen before Vite builds its graph (`@pramen/cms-astro`).** The shell
  used to pick between the packaged editor and a host-built one at render time, behind
  conditional `?url` imports. Vite still saw them: in dev it treated the unreferenced CSS
  import as a module and injected the packaged stylesheet on top of the host's, which is the
  two-generations-of-podoba problem `editorAssets` exists to end, and a build emitted both
  assets as orphans. The integration now selects an asset module at `astro:config:setup` and
  hands it over as `pramen:cms/admin-assets`, so a custom build has no packaged imports at
  all, and dev serves the six packaged files directly rather than as URL-module stubs.
  `editorAssets: ""` is warned about and ignored instead of silently landing between the two.

- **`@pramen/cms-theme-gs`: the Graphic Standard look for the editor, as a package.** The one
  deployment that ran the editor in GS's clothes kept the whole look inside its own repo: six
  components, a nav function, a stylesheet and a build script, plus (until the slots, i18n and
  layout variables below) some seventy string replacements against our source. The next GS
  project would have copied all of it. The theme is now built on public seams only: a module per
  slot typed against `@pramen/cms-editor/slots` (`pageHeader` as GS's `BrandPageHeader` with the
  editor's own action in a `CtaPill`, `home` as the GS dashboard with live counts, `detailHeader`,
  `mediaDetail` as the asset preview modal, `mediaGrid` as `AssetMasonryGrid`, and `nav`), copy
  through `@pramen/cms-editor/i18n` in English and Czech, and a `theme.css` the host imports from
  its own Tailwind entry.

  ```ts
  await buildEditor({ outdir, designSystem: root, ...gsEditor({ styles: resolve(root, "src/admin/editor.css") }) });
  ```
  ```js
  pramenCms({ admin: { ...gsAdmin, editorAssets: "/admin", locale: "cs" } });
  ```

  Project rules stay in the project and extend the theme rather than fork it: `composeNav(myStep,
  gsTransformNav)` for the nav, `createHomeScreen({ title, sections })` for the dashboard (with
  the stat loaders exported from `@pramen/cms-theme-gs/dashboard-data`), and `gsEditor({ slots })`
  to point a slot at the project's module. No font files ship (GT America is commercial; the
  README has the host's `@font-face`) and no token snapshot either: `@podoba/tokens` takes GS's
  values in podoba#37, and the few rules that exist only until that release are marked
  `TODO(podoba#37)`. Peer dependencies: `@pramen/cms-editor` (same version), `@podoba/react`
  0.0.42 or newer, React 19. `example/site` builds a themed editor with `build:admin-gs`.

- **The editor speaks Czech, and any deployment can pick its language (`@pramen/cms-editor`,
  `@pramen/cms-astro`, `@pramen/cms`).** Every word the editor shows (buttons, headings,
  dialogs, empty states, error banners, `confirm()` prompts, aria-labels, counts, dates) now
  comes from a message catalog, and two ship: `en` (the default, unchanged apart from the em
  dashes noted under Changed) and a complete `cs`. The one deployment that ran the editor in
  Czech rebuilt it with some sixty `.replace()` calls against our source; a `locale` removes
  them.

  ```ts
  pramenCms({ admin: { locale: "cs", messages: { "nav.settings": "Nastavení účtu" } } })
  ```

  `locale` also becomes the shell's `<html lang>` (the editor re-stamps it with what it
  resolved); an unknown one is warned about and the editor stays English. `messages` replaces
  single strings of the chosen catalog by key; a bad key or shape is warned about and skipped.
  Counts are real plural messages over `Intl.PluralRules` (Czech has four categories: 1 soubor,
  2 soubory, 1,5 souboru, 5 souborů), dates and numbers use `Intl` with the configured tag.

  **Content types and collections declare their own words** (`labels` on `defineContentType` /
  `collection`, stored in the new `cms_content_types.labels` column, validated by the new
  `normalizeEntryLabels`): `{ newItem: "Nový článek", count: { one: "článek", few: "články",
  many: "článku", other: "článků" } }`. The page list's "+ New page" and "N pages total" were
  the same for every type, and a collection lower-cased its label into "+ New lecture"; a type
  without labels now falls back to neutral catalog wording ("+ Nový obsah", "5 záznamů") rather
  than a guessed gender or plural.

  **Themes translate through a public runtime entry, `@pramen/cms-editor/i18n`:** `useLocale()`,
  `useI18n()` (`t`, `tp`, `plural`, `number`, `date`, `dateTime`, `relative` in the editor's
  language), `t()` and `plural()` for code outside a component, and `defineMessages({ en, cs })`
  for a theme's own strings with a per-key English fallback. The language is one module-level
  instance per page load, and `buildEditor` pins the `@pramen/cms-editor/i18n` specifier to the
  source it builds, so a slot that imports it by package name (even from a theme with its own
  nested install) shares the editor's instance; `test/cms-editor-host-build.test.ts` proves it
  on a bundle.

- **Override slots and nav hooks: a theme replaces the editor's pieces without touching its
  source (`@pramen/cms-editor`, `@pramen/cms-astro`).** `buildEditor({ slots })` had one slot,
  `pageHeader`. The one deployment that rebuilds the editor for its design system got the rest
  of the way with string replacements against our source: `routes/home.tsx` swapped for a
  dashboard by `onLoad`, a detail header spliced into `schema-builder.tsx` and the page editor
  (with the toolbar's own back button and title cut out), the media grid and its detail dialog
  sliced out by `indexOf`, a nav function injected into `chrome-topbar.tsx` beside an inline
  remap of the lit key (so the sidebar had none of it), and an account-menu row threaded as an
  `onStructure`/`showStructure` pair through `_layout.tsx`, `chrome-shared.tsx` and both
  chromes. Every one of those is now a named seam:

  | Slot | Replaces | Your module exports |
  |---|---|---|
  | `home` | the SCREEN at `/` (the route stays ours) | `HomeScreen` |
  | `detailHeader` | the way back and the title on every detail screen | `DetailHeader` |
  | `mediaDetail` | the dialog frame around one media file | `MediaDetailFrame` |
  | `mediaGrid` | the media library's grid and its empty state | `MediaGrid`, `MediaLibraryEmpty` |
  | `nav` | hooks over the nav and the account menu | `navHooks` |

  **Every contract is a type**, published as `@pramen/cms-editor/slots` (`HomeScreenProps`,
  `DetailHeaderProps`, `MediaDetailFrameProps`, `MediaGridProps`, `NavHooks`, ... and
  `PageHeaderProps` for the existing slot), and each default is declared against the same type.
  The module is a leaf that imports only types from other leaves, so a theme typechecks against
  it with no route table, no app context and no relative path into `src/`; everything a slot
  needs from the running editor arrives as props. A test builds the editor with every slot
  filled by fixture modules that use only those public imports, checks each one landed and each
  default is gone, and typechecks the fixtures under a stricter config than ours.

  **`home` slots the screen, not the route**, which is what answers the reasons the landing
  route was turned down as a slot last time (it would have put `@buzola/router` in every host's
  build, and handed each host the collections-only and split-by-type redirects to
  reimplement, which the one host that tried simply dropped). The route computes the decision
  (`homeLanding`) and hands it down as `landing`, with `goToLanding()` and, when the pooled page
  list is itself the home screen, `pageList`. The default follows it exactly as before.

  **One detail header, everywhere.** The "← Types / title" row was written out seven times
  (collection item, block type, content type, menu, vocabulary, widget area, and inside the page
  editor's toolbar); it is one `DetailHeader` now. The page editor uses it too: its toolbar
  keeps the status pill, the save state and the actions, and the way back and the title moved
  into the header above it, where a theme's header replaces them instead of sitting beside a
  second copy. Because the header scrolls away, the page editor now publishes the page's title
  as the chrome's breadcrumb (it deliberately did not while the sticky toolbar carried it).

  **`mediaGrid` stays a slot rather than adopting podoba's `AssetMasonryGrid` /
  `AssetLibraryPreview` / `AssetSelectionEmpty` by default.** They need podoba 0.0.35 (we pin
  0.0.34, and the eight releases since restyle many other components), a masonry layout needs
  per-file dimensions the stored media do not carry, and their look is the Graphic Standard's.
  A theme built with `designSystem` links its own podoba and can use them through the slot today.

  **The nav hooks run upstream of both chromes**: `transformNav({ sections, active, isAdmin,
  me })` returns the sections to render and the key to light, and the sidebar, the topbar, the
  breadcrumb and the account menu all read that one answer. A transform that throws or returns
  junk is logged and the untransformed nav is rendered, since a throw there would otherwise be a
  blank admin. `accountMenu` adds rows (`{ label, page, params?, icon?, requiresNav?, visible? }`)
  between the theme toggle and Settings, each a guarded in-app navigation; the chromes render
  them from one `accountItems` prop and know nothing about any particular row. `requiresNav` is
  checked against the nav as BUILT, so a theme that hides Types and offers "Content structure"
  in the account menu instead does not hide the row along with the entry.

  **`buildEditor` checks slots by name before building**: an unknown slot and a path that does
  not exist both fail up front, naming the slot. A relative slot path now resolves from the
  working directory, which the README's own example already assumed.

- **`admin: { hideControls, accountMenu }`: search, filters and account-menu rows as deployment
  options (`@pramen/cms-editor`, `@pramen/cms-astro`).** Whether a CMS wants search and filters
  is a product decision, and the deployment that decided against them made it by deleting the
  controls from our source with regular expressions. `hideControls` takes `"mediaSearch"`,
  `"mediaFilters"` (the sort menu, tag menu and type chips) and `"relationSearch"` (the picker's
  search input). Default unchanged: everything visible. Hiding a control never narrows a list,
  since its state stays at the default. `accountMenu` is the runtime-config form of the nav
  hook's rows, for a deployment with no build: a page id is validated against the editor's
  routes, `requiresNav` states the capability, and anything malformed is warned about and
  dropped rather than thrown on, like `layout` and `brand`.

- **Fixed: the standalone admin loaded NC Fontina and never used it (`@pramen/admin`).** Its
  `index.html` linked podoba's `fonts.css` BEFORE the compiled `app.css`. Both declare
  `--font-sans` on `:root`, so the later one wins, and `fonts.css` exists to point that token
  at the face: linked first, the compiled tokens put the fallback stack back. Now linked after,
  as `buildEditor` already appends it.

- **The editor's layout is theme: width, gutter, page padding and chrome metrics are CSS
  variables (`@pramen/cms-editor`).** A host that built the editor against its own design
  system could recolour it but not re-proportion it: the 1200px column and the 28px gutter
  were literal classes in a dozen screens (only some of them through `WRAP`), and the chrome's
  height and the air under it were an inline style, which no stylesheet can beat. The one
  real consumer so far rewrote our source at build time (`replaceAll("max-w-[1200px]", ...)`
  across ten files) and injected a class to add padding.

  Now `app.css` defaults `--pramen-content-max`, `--pramen-gutter`, `--pramen-page-pt`,
  `--pramen-page-pb`, `--pramen-chrome-h` and `--pramen-chrome-pad` on `:root`, inside
  `@layer base`, with the topbar's two metrics under `:root[data-pramen-chrome="topbar"]`
  (`main.tsx` writes the attribute before the first render). A host overrides any of them
  with a plain `:root { ... }` in the stylesheet it passes as `styles`: unlayered beats
  layered, so it wins without matching our selector. The screen header, the page editor's
  toolbar and both bars read the same gutter, so their contents stay aligned with the page
  below; both bars take their height from `--pramen-chrome-h`, so the bar and every sticky
  offset under it move together.

  **The defaults change** to the Graphic Standard AppShell's proportions: full-width content
  (was capped at 1200px), 24px gutters (was 28px), no padding above a page and 24px below it
  (was 8px and 32px), and 48px between the topbar and the first panel (was 24px; it scrolls
  away, so it is not pinned space). The sidebar keeps no gap under its bar. A deployment that
  wants the old look sets `:root { --pramen-content-max: 1200px; --pramen-gutter: 1.75rem;
  --pramen-page-pt: 0.5rem; --pramen-page-pb: 2rem; }`. `chromeVars` and `CHROME_METRICS` are gone; a test now fails
  if a screen hardcodes the width or gutter again (it found the sidebar's error banner, still
  on `mx-7`).

- **Fixed: `editorAssets` no longer leaves the packaged assets loaded anyway
  (`@pramen/cms-astro`).** The shell imported `editor.js`, `editor.css` and the four
  `panel-*.js` with static `?url` imports, which ran for every deployment, including one
  that had set `editorAssets` and therefore names none of them. An unused `?url` import of a
  CSS file is not free: in dev Vite treats it as a CSS module and **injects it as a `<style>`
  tag**, so a host that built the editor against its own design system got the packaged
  stylesheet, with the podoba generation this package pins, on top of its own. That is
  exactly the two-generations problem `editorAssets` exists to end, reappearing through an
  import nothing references. In a build both assets were still emitted into the client bundle
  (~1.3MB) as orphans nothing loads.

  The six imports are now dynamic and behind the condition, so the packaged URLs are resolved
  only when they are the ones being served, and `adminAssetUrls` throws on "neither" rather
  than returning six empty strings. Found by converting a real site to `buildEditor()`; the
  shell's import shape is pinned by a test.

  **This does NOT stop the dev-mode injection, and the entry above overstated it.** Measured
  after the fact on 0.0.74: a dynamic `import()` with a literal specifier is still an edge in
  Vite's module graph, so Astro's dev pipeline still collects the stylesheet and injects it.
  What the change buys is that the packaged URLs are no longer *resolved* for a host that
  names none of them, plus the throw.

  The injected sheet turns out to be inert rather than harmful, which is why this is not
  urgent: a host's tokens are declared in a plain `:root`, while the packaged stylesheet's
  come through `@theme` into `@layer theme`, and unlayered declarations beat layered ones in
  the cascade whatever the source order. Verified by comparing all 128 of one host's tokens
  against their computed values in the browser: every one of them wins. The remaining cost
  is weight: a wasted stylesheet download in dev and ~1.3MB of orphan assets in the build.

  The real fix is for the integration to inject a DIFFERENT shell entrypoint when
  `editorAssets` is set, so the packaged assets never enter the graph at all. Not done here.

- **`admin: { pageHeader }`: a deployment dresses the screen header without touching the DOM
  (`@pramen/cms-editor`, `@pramen/cms-astro`).** The sticky panel carrying the `<h1>` and the
  primary action was the one surface a host could not influence: `brand` and `layout` dress the
  chrome and `panels`/`adminPage()` add whole screens, but the editor's OWN screens were closed.
  So a project reached for the only hook left: a stylesheet selecting on the header's internal
  DOM (`div.sticky[class*="max-w-[1200px]"] > div.relative.isolate… > div.relative.grid >
  :not(h1)`), which encodes the gutter, the panel's radius, the grid and the fact that the cover
  art is a direct-child `<svg>`. The release that reworked the header would have voided it with
  no error anywhere.

  Three tokens replace it: `variant` (`"cover"`, the seeded artwork every screen has today |
  `"flat"`, the panel without it | `"bare"`, no panel at all), `accent`, and `titleFont` for the
  `<h1>`. Unconfigured renders identically: same panel, same art, same classes.

  **`accent` is PARSED, not passed through**, and that is the substance rather than a
  restriction. A structural hook cannot tell one screen from another or a container from the
  control inside it, and both cost a real bug in the version that shipped: a label injected for
  "the header's action" read `New + Upload` on Media, and a rule meant for the panel landed on
  the button too: white on mint, 1.58:1. Here the host names ONE colour and the editor derives
  what the host got wrong: the label colour on it (whichever of podoba's ink and paper wins on
  WCAG contrast) and the hover shade (a dark accent lightens, a light one darkens, because a fixed
  direction takes a mint button somewhere invisible). Which is why `var(--your-token)`, `oklch()`
  and any colour with alpha are refused with a warning rather than honoured: a value whose
  contrast cannot be computed is one where the derivation silently stops happening, and that is
  the 1.58:1 back. An accent no label reads on is still applied, with the ratio named.

  The accent lands as podoba's own custom properties (`--color-brand-primary`,
  `--color-fg-inverted`, `--color-neutral-600`) **scoped to the header element**, so it reaches
  whatever control the slot holds (today a `Button`, tomorrow a second one beside it) without
  every future control remembering a prop, and nothing outside the header moves. Resolution
  lives in the leaf `page-header-style.ts` beside `brand.ts` and `chrome.ts`, with their rule:
  read at module load, every malformed value warned about and fallen back rather than thrown on,
  because a throw there is a blank page. Closes #60.
- **The editor's build, as an API (`@pramen/cms-editor`, `@pramen/cms-astro`).**
  `buildEditor()` from `@pramen/cms-editor/build` is the same build that produces the published
  `dist/`, parameterized: `designSystem` links podoba and React out of your project instead of
  ours, `styles` compiles the stylesheet from your own Tailwind entry, and `slots` puts your
  component in place of one of ours (today: `pageHeader`). `admin: { editorAssets: "/admin" }`
  then points the mount at what you built. Called with only `outdir` it reproduces the published
  bundle byte for byte, and `scripts/build.ts` is now a caller of it.

  This exists because the published bundle is **sealed**: `editor.css` is Tailwind already
  compiled against the podoba tokens this package pins, with the web font inlined as a data:
  URI, and `editor.js` has podoba's components compiled in. Self-contained is what makes the
  drop-in mount work with no build config, and it means a site whose own design system is
  podoba gets our generation of it, with no configuration that can reach inside a compiled
  bundle to change it. A deployment hit exactly that and rebuilt the editor out of the `src/`
  we ship, getting the rest of the way with ~70 string replacements against our source
  (several by `indexOf` + `slice`), every one of them a silent break waiting for the next
  release.

  Three things are deliberately *not* here. **CSS is a separate option** rather than falling
  out of `designSystem`, because Tailwind resolves a bare `@import` from the directory of the
  file that wrote it: our `app.css` resolves podoba out of our `node_modules` wherever it is
  compiled from, so a host's tokens can only arrive through a stylesheet in the host's own
  tree. Setting one without the other links your podoba against our compiled tokens: it comes
  up, the colours are subtly not yours, so the build **warns**. **Slots are few**: one, because
  a slot is a standing promise that a component's props are stable, and `pageHeader` takes the
  same `{ lead, em, children }` it has taken since it was one component. The landing route was
  tried and rejected: `routes/home.tsx` is a buzola `createPage()` carrying the redirect rules
  for collections-only and split-by-type deployments, so slotting it would put `@buzola/router`
  in every host's build and hand over redirects the one deployment that tried simply dropped,
  leaving `/` landing nowhere on a collections-only site. **A slot that stops resolving is a
  build error**, not a silent fallback to ours.

  `admin.editorAssets` takes one directory rather than six URLs because the four `panel-*.js`
  shims re-export the export names of the React *their* bundle linked: a packaged shim beside a
  host-built editor is a browser link error in someone else's panel. A relative base is refused
  outright: `"admin"` resolves against the current admin route, so it would work at `/__admin`
  and 404 at `/__admin/pages/42`.

- **A SECOND editor chrome: the horizontal Graphic Standard bar (`@pramen/cms-editor`,
  `@pramen/cms-astro`).** `admin: { layout: "topbar" }` swaps the sidebar rail for podoba's
  `Topbar` used the way the Graphic Standard apps use it: brand left, tabs pushed right, the
  account avatar as a bare circle at the end, a 77px bar with a hairline under it and gs's air
  below that. Everything under the chrome is unchanged: the same screens, the same theme and
  sign-out in the avatar menu, the same unsaved-changes guard on every way out. The default
  stays `"sidebar"`, and an existing deployment renders identically (the DOM gains two
  wrappers (one declaring the chrome's custom properties, one carrying a 0px gap) and every
  measured offset is unchanged).

  The bar does **not** revive the horizontal scroller the rail was built to replace. Twelve
  destinations in a row at 1280px was a dense unlabelled ribbon over a scroller you had to
  scroll to discover what was in it; here the **first** nav group renders as flat tabs and each
  later group folds into a dropdown (`topbarNav`), so a full admin reads as
  `Pages · Lectures · Media · Site ⌄ · Apps ⌄ · System ⌄` plus the avatar. A dropdown among the
  tabs is the gs bar's own shape (its app switcher is one) so it stays one design rather than
  a compromise bolted onto it. Below `md` the whole nav moves into a dialog behind a hamburger
  (React Aria's, via podoba's `Dialog`, so the focus trap and Esc are the design system's).
  The breadcrumb keeps only its **detail** half, beside the wordmark: the lit tab already names
  the section, and a second row that appeared only on detail screens would change the chrome's
  height. An `extraNav` link stays a real anchor with its `rel` and `target` wherever it lands.

  What made this a seam rather than a fork: `routes/_layout.tsx` now **derives and does not
  draw**: it builds the nav, works out what is lit, and hands `chrome-sidebar.tsx` or
  `chrome-topbar.tsx` the same `ChromeProps`. The subtle half (the order rule, the
  percent-decoding in `segmentAt`, the guard, the same-tab containment rules) has exactly one
  implementation, and a third shape is markup. The chrome's HEIGHT is the one thing that
  differs and that screens depend on: `page-header.tsx` and the page editor's toolbar and
  inspector are all sticky beneath it, so it moved from two literal Tailwind classes to a CSS
  custom property set once by the chrome and defaulted in `app.css` (a screen rendered outside
  the chrome, in a panel or a test, still lays out). Those class strings name the property as
  literal text on purpose: Tailwind v4 finds utilities by scanning source, so a built
  `` `top-[var(${VAR})]` `` is a rule that is silently never generated and a sticky header that
  silently stops sticking.

- **Custom admin PANELS: a project's own React screen inside the editor's chrome
  (`@pramen/cms`, `@pramen/cms-editor`, `@pramen/cms-astro`).** Block Kit is a server-driven
  vocabulary, and the properties that make it safe are the same ones that cap it: the whole page
  comes back on every interaction, so an input cannot fire one, every control is disabled for the
  round trip (focus and caret with it), a row cannot expand, and there is no link, no redirect,
  no dialog, no autofocus and no date input. Those are not gaps to patch one element at a time.
  The thing a project reaches for instead is what this replaces: a standalone React SPA served
  next to the editor with the chrome rebuilt by hand: "it goes outside the application, it does
  not even have the same layout".

  `adminPanel(slug, { label, icon, navOrder, roles })` is the **same registry entry** as
  `adminPage()` with the render moved to the browser. Same slug space, same `/apps/:slug` route,
  same "Apps" nav band, same `listAdminPages`, which is the part that matters: **the server owns
  the entry, the bundle owns only the component.** The role filter is therefore identical, so a
  panel the caller may not open is absent from the listing exactly as a Block Kit page is; and a
  bundle that fails to load renders a diagnostic naming the slug rather than making a nav section
  quietly cease to exist. A slug used by both kinds is a boot error, because they share a route.

  A panel is written as **ordinary React**: `import { useState } from "react"`, nothing in the
  source marking it as a panel except one `registerPanel({ slug, render })` call, and built with
  react, react-dom and both JSX runtimes marked **external**. The editor publishes its own React
  on `globalThis.PRAMEN_CMS_EDITOR_RUNTIME` and the shell emits an import map pointing those four
  specifiers at generated shim modules that read it back out, so a panel links against the React
  already on the page. Two copies would share no hook dispatcher and the panel's first `useState`
  would throw. The shims are GENERATED from the editor's own React namespaces at build time
  (`dist/panel-react.js`, `panel-react-dom.js`, `panel-jsx-runtime.js`, `panel-jsx-dev-runtime.js`),
  so their export lists cannot drift from the React actually loaded: a hand-written list is a
  copy of React's export table whose first omission surfaces as a browser link error in someone
  else's bundle. The dev JSX runtime is mapped deliberately: unmapped, it is the one bare import
  that still RESOLVES, from the consumer's own `node_modules`, silently producing the second React
  the whole mechanism exists to prevent.

  A panel is handed four things and no more: `api` (a narrow `call`/`resolve` view of the
  session, not the editor's whole `Api` class), `basePath` (so links stay inside the mount
  prefix), `theme`, and `setError` (the chrome's one error banner). The identity is deliberately
  absent: it is one `api.call("me")` away, and a panel branching on the caller's roles to decide
  what to show is doing client-side authorization, where the gate that counts is `roles` on
  `adminPanel()`.

  Delivery is `admin: { panels: ["/admin/curation.js"] }` on `pramenCms()`. The **editor imports**
  those URLs rather than the shell script-tagging them: a panel bundle cannot evaluate before the
  shared React is published, and neither script order works: first is too early, second races the
  first render. The loads do not block the first paint (the panel route re-reads the registry as
  registrations land), a bundle that 404s costs its own panel and nothing else, and a URL that is
  not http(s) is refused with a warning, because these strings are imported, which is to say
  executed.

  A panel renders behind an **error boundary**, because it is someone else's component in this
  app's React tree and React unmounts the whole root on an uncaught render error. Without one,
  a bad panel does not break a screen, it blanks the admin: no sidebar, and no way off the route
  that is failing. The fallback names the panel and the failure; the chrome survives.

  A registration must **state the runtime contract it was built against** (`contract: 1`), and a
  mismatch is REFUSED. A panel bundle is compiled at the project's build against whichever React
  it has installed and linked at runtime against the React the editor loaded; nothing in the
  loading path notices when those disagree, so a React major in `@pramen/cms-editor` would move
  every existing bundle onto a React it was never built for, surfacing as a missing export or a
  differently-behaving hook inside a stranger's minified bundle. The number is the only fact
  about the BUILD that survives into it, which is also why it is a literal in the bundle's
  source and is deliberately **not** published on `PRAMEN_CMS_EDITOR_RUNTIME`: a number read off
  the runtime and passed back would be the editor comparing its own value to itself, green
  against every editor forever. Both directions are refused (a stale bundle is told to rebuild,
  a bundle built for a newer editor is told the deployment is out of step), and the refusal is
  rendered on the panel's own route naming the slug and the fix, rather than only warned to the
  console under the generic "no panel is registered for this slug", which would be true and
  useless, since the bundle is listed, loaded, ran and called `registerPanel`. What bumps the
  number is written down at `PANEL_RUNTIME_CONTRACT` (a React major here, a change to what a
  panel is handed, a name leaving the published runtime, and nothing else), and a test pins it
  to the `react` range in the package manifest so a React upgrade cannot silently leave it
  behind.

  **ACTION REQUIRED (none for existing deployments; one for anyone reading `listAdminPages`).**
  `AdminPageMeta` now carries `kind: "blocks" | "panel"`. Every existing `adminPage()` reports
  `"blocks"`, and the editor treats an absent or unrecognised kind as `"blocks"`, so an older
  server and a newer editor keep working in both directions.

- **Block Kit: a table row can act, and a field can be wrong (`@pramen/cms`, `@pramen/cms-editor`).**
  Two gaps that between them decided whether a project screen could be an `adminPage` at all.

  A **table cell may now hold an element** (`AdminCell = string | number | boolean | null |
  AdminElement`), and `table` takes an optional `block_id`. `TableBlock` was the one
  interactive-capable block the editor never handed the value bag or `onFire` to, so a list of
  830 venues with a per-row control had to be written as 830 `actions` blocks: a table with the
  table taken out of it. The element goes in the CELL rather than in a per-column declaration
  because everything about a row's control is a fact of the row: the `value` is that row's id,
  the label is "Hide" or "Show" depending on its state, and a row that must not be touched
  carries no control. A cell renders its element through the same `ElementView` an `actions`
  block uses, on the same page value bag, so a row's button reaches the handler with exactly
  what a toolbar button reaches it with: the row is identified by the button's `value`, the
  idiom that already existed. Values and elements are told apart by SHAPE (an element is an
  object, a display value never is), and `normalizeAdminResponse` enforces it, so `rows: found`
  is named at the boundary instead of rendering a column of `[object Object]`.

  An **input** in a cell has no such carrier: the editor keys the page's whole value bag by
  `action_id`, so a per-row input must mint a per-row id (`hours:<row id>`), and a response
  where two inputs share one `action_id` is now REFUSED with a message that says so. That check
  is page-wide (form, actions and cells share one bag), and it is new for existing pages too: an
  `action_id` reused across two inputs was already one field wearing two hats, which only ever
  showed up as a field that mysteriously carried someone else's value. Buttons are deliberately
  not claimed: repeating one down a column is how a row column is written.

  Every input also takes an optional **`error`**, drawn under that input (`role="alert"`, with
  `aria-invalid` on the control). The page-level `toast` was the only failure surface there was,
  and it is the wrong one for "25:00 is not a time": it names no field, it is gone in three
  seconds while the bad value is still on screen, and `form` renders a flat list of inputs, so a
  page could not even interleave a `context` block to put the message where it belongs. Errors
  are part of the render, not client state (the whole page comes back on every interaction) and
  they do not block submitting the fix. The generic "Fill in: …" hint for empty required fields
  is unchanged; the two answer different questions.

- **`app.migrations`: imperative, recorded data migrations (`@pramen/server`).** Schema
  reconciliation is a diff between two table SHAPES, so it can only ever enact structure: there
  was no way to express a TRANSFORMATION: split a column, backfill the nullable column
  `ADD COLUMN` just created, rewrite units, normalize a `t.json()` blob whose shape changed.
  That work ended up as a hand-written admin handler someone curls once per tenant and hopes
  they got them all, with no record that it ran and no ordering guarantee against the schema
  change that made the column exist. Structure stays declarative; data is now imperative,
  ordered, and recorded: each `{ id, partition?, up(ctx) }` runs at most once per
  `(id, partition)`, its ledger row written in `_pramen_migrations` in the same transaction as
  its work, between `migrate()` and `app.bootstrap` on both the DO and D1 boot paths.

  `app.bootstrap` could not be stretched to cover this and the differences are the ones that
  matter: bootstrap runs on every boot, MUST be idempotent, and swallows its errors. A
  migration runs once, need not be idempotent (a backfill that doubles on the second run is the
  whole point), and **fails closed**: a throw writes no ledger row, aborts the boot, and
  retries on the next fetch rather than marking a half-finished backfill as done. There are no
  down migrations, deliberately.

  The claim carries a **lease**, because D1 has no single writer: one atomic upsert inserts the
  row, steals one whose lease has expired, or does nothing, and only the runner it hands the row
  to runs the migration. A runner meeting a live lease waits for the holder rather than skipping
  past it: skipping would serve traffic against half-migrated data and strand the migration if
  that holder then failed, and a holder that dies mid-backfill without releasing, which no
  compensating delete can cover, is recovered by its lease expiring. Ledger over HTTP at
  `GET /admin/migrations?tenant=&partition=`
  (admin-gated, both stores) and in the CLI as `pramen migrations list` / `pramen migrations
  status [--tenant t] [--all-tenants]`. The latter is the only honest answer to "is it safe to
  delete this migration?", since migration is lazy and per-DO and a tenant nobody has touched is
  still unmigrated (the same trap `renamedFrom` carries).

### Changed

- **`@buzola/*` is now `^0.0.25` (`@pramen/cms-editor`).** It requires React 19, which the
  editor already uses, and its codegen emits `lazyRoute()` route entries.

- **An invalid bearer token is a 401, not anonymous (`@pramen/server`, `@pramen/client`,
  `@pramen/cms-editor`; #76).** A request that SENDS a token the Worker cannot verify
  (expired, forged, malformed, signed with a rotated `AUTH_SECRET` or JWKS key) is answered
  `401 { code: "unauthorized", error: "invalid or expired token" }` instead of running as
  anonymous, where it got a 403 indistinguishable from a missing permission. A `/live` upgrade
  with such a token is accepted and closed with 4401. No token still means anonymous. **A
  client that keeps sending a stale token to public calls (a `login` on `main`) now gets 401
  there**: `@pramen/client` drops a refused token itself and reports it through the new
  `onUnauthorized` option, and a live socket closed 4401 stays down with an `unauthorized`
  connection error until `setToken`. The editor sends the user to sign-in on that 401, which
  covers what its local `exp` check cannot see.
- **Every auth factory takes the users table, and sessions carry it (`@pramen/auth`).**
  `createAuthHandlers` and `createMagicLinkAuth` gain a `table` option, so signup, login, `me`,
  `refreshSession`, `inviteUser` and `loginWithMagicLink` no longer hard-code `auth_users`.
  Every factory now validates and quotes the name the same way, so a table named after an SQL
  keyword works in `listUsers`, `changePassword` and the reset and verification flows too. A
  session minted from a custom table carries a `usersTable` claim, and `refreshSession` and
  `me`, `changeEmail`, `changePassword` and `requestEmailVerification` honor only their own
  table's sessions. Without that, a token from one table could be refreshed into another
  table's roles, or change another table's row, for the same username. Sessions from
  `auth_users` carry no claim and are unchanged. A custom-table session minted before this
  release (an OIDC sign-in with `table`) has no claim, so it must sign in again before it can
  refresh or use self-service; so must an external-IdP token against a custom table's
  self-service handlers.
- **Admins see OIDC profiles in `listUsers` (`@pramen/auth`).** `profile` joined the default
  `adminReadFields`, so every admin now receives each user's stored profile (by default the
  IdP's `name` and `picture`, or whatever a custom `mapProfile` stores). A deployment whose
  `mapProfile` keeps claims admins should not see must pass its own `adminReadFields` to
  `authPolicies`.
- **Editor listings are podoba `Table`s (`@pramen/cms-editor`, `@pramen/admin`,
  `@pramen/cms-theme-gs`).** podoba 0.0.49 unified its table into one look (mono header labels,
  row and cell rules, pressable rows), and every list screen now renders through it instead of
  hand-drawn card rows: pages, collection rows, block and content types, menus, taxonomies,
  widget areas, redirects, users, and Block Kit's `table` block (built from the table parts,
  since it has no sorting or row press). Rows that open something are pressable `TableRow`s
  (`role="button"`, named by `aria-label`, Enter/Space); redirects and users keep their row
  buttons in a trailing column. Lists stay unsorted because they are paged from the server.
  New catalog keys `table.*` for the column headers (English and Czech); the per-row count
  strings `schema.fieldCount`, `schema.regionCount`, `menus.itemCount` and `widgets.count` are
  gone, since a count now sits under its column's header. `ROW_BUTTON` is removed from
  `chrome.ts`. All packages require podoba 0.0.49.
- **podoba 0.0.50, and the GS theme drops its podoba#37 workarounds (`@pramen/cms-editor`,
  `@pramen/admin`, `@pramen/cms-theme-gs`).** 0.0.50 ships GS's token values (tracking
  included), docks a `BrandPageHeader` CTA only below 640px, and marks a docked CTA with
  `data-mobile-cta-dock`. So `theme.css` no longer resets `letter-spacing` on `body`, no longer
  forces the CTA back into the header between 640px and 767px, and reserves the dock's room with
  podoba's `mobile-cta-dock-inset` on any page that has a docked CTA, instead of a measured 100px
  on a list of known headers. The `gs-panel-hero` class is gone: a host's own `BrandPageHeader`
  gets the same behaviour with no class. The theme's peer range is `>=0.0.50`.
- **Page canvas blocks read as cards (`@pramen/cms-editor`).** Each block is a bordered card
  with its type label at full strength, instead of a chrome-less row under a label faded to 60%:
  editors could not tell where one block ended and the next began. The between-blocks inserter
  is always visible as a faint line labelled "Insert block here" (it was a 12px strip at
  opacity 0, found only by a pointer resting exactly in the gap), so inserting between two
  blocks no longer looks impossible. It now sits only between two cards, not above the first
  one: a block goes first by adding it and moving it up. The move and remove buttons stay at
  60% until the card is hovered or focused. `Inserter` is exported for tests.
- **OIDC binder cookie is per attempt (`@pramen/auth`).** `pramen_oidc` became
  `pramen_oidc_<hash of the state>`, so overlapping sign-ins in two tabs no longer overwrite
  each other's binder. A login in flight across the deploy has to be restarted.
- **English copy without em dashes, and real plurals (`@pramen/cms-editor`).** Moving the copy
  into the catalog changed a few English strings on purpose: every em dash in UI text became a
  colon, a comma, parentheses or a full stop (e.g. "Example cms: home", "Account: …", "A URL
  segment: terms live under it", "Roles (comma-separated, e.g. editor, reviewer, admin)"), and
  the "missing value" placeholder is an en dash; "N item(s)", "N field(s)", "N region(s)",
  "N widget(s)" and "N default block(s)" are plural messages ("1 item" / "3 items"). The
  select field's "Načítám…" (hard-coded Czech in an English editor) is now "Loading…". The
  page editor's ↑ / ↓ / ✕ block controls and the repeater's controls gained accessible names.
  `COMMON_COPY` (`copy.ts`) is gone, `listSummary`'s `CountWords` is `{ empty, forms }` (plural
  forms) instead of `{ empty, one, many(n) }`, and `MEDIA_SORT_LABELS` / `MEDIA_KIND_LABELS` /
  `TAXONOMY_TARGET_LABELS` became `*_KEYS` maps into the catalog.

- **The editor's primary nav is a sidebar with icons and groups (`@pramen/cms-editor`).** It was
  a row of tabs in the podoba topbar, which is a brand-left / few-tabs-right bar and fits a few
  tabs. A real deployment is not a few: Pages (or one tab per content type), N collections,
  Media, Menus, Taxonomies, Widgets, Redirects, any Block Kit page, Types, Users, Settings and
  whatever `extraNav` adds is a dozen-plus destinations. Past six or seven they became a dense
  unlabelled ribbon and then a horizontal scroller: a nav you have to scroll to discover, which
  is the one thing a primary nav must not be. The rail shows every destination at once, with an
  icon per row and headings that group them; below `md` it collapses to a disclosure under the
  wordmark. Everything else stays podoba (ghost pills, `text-compact`, the surface and border
  tokens); only the chrome's layout changed, and no page's own content moved.

  The groups (Content, Site, Apps, System) are BANDS OF `order`, not a hand-written list of
  sections, so the module's one contract still decides everything: an entry placed at
  `NAV_ORDER.pages + 50` is in Content and one at `NAV_ORDER.menus + 10` is in Site, exactly as
  the number reads. Enumerating keys instead would have let a host-placed entry land visually
  inside a group it is not a member of. Empty groups are dropped, and a deployment with only one
  group (collections-only, no site furniture) gets no headings at all: a single heading over a
  whole rail captions a list with no sibling to distinguish it from.

  A collection's or a Block Kit page's declared `icon` now goes in the ICON COLUMN. It used to be
  prepended to the label, where it read as part of the words, wrapped with them, and could not be
  aligned with anything; anything declaring none gets its section's glyph, so the column has no
  ragged edge. The glyphs podoba does not ship yet live in `cms-editor/src/icons.tsx`, drawn on
  its exact 24×24 / 2px-round grid so the nav reads as one family.

  The rail is shaped like NOTION's, which is the shape this kind of nav has converged on and the
  one an editor already knows how to read: a ground of its own (`surface-card` against the
  content's `surface`), so the two regions separate without a rule between them; dense rows
  (13px label, 15px icon, ~26px tall, a list to scan, not a strip of buttons to aim at, which
  is what podoba's `rounded-full` / `py-2` action pill made them); and **collapsible groups**,
  the fold remembered per browser in `localStorage`. In DARK, podoba maps `surface-card` onto
  `surface`, so there the hairline does the separating, which is why the border is
  unconditional and the tone is not. The active row also takes `font-medium`: podoba has one
  muted-surface token, so hover and active are otherwise the same pixel and "where am I"
  disappears under the cursor.

- **The media library can be searched, sorted and filtered (`@pramen/cms`, `@pramen/cms-editor`).**
  `listMedia` gains `q`, `sort` (newest/oldest, name A–Z/Z–A, largest/smallest) and `kind`
  (image/video/audio/document/other), and the library gets a search field, a sort menu and a
  row of type chips. All three are SERVER-side, because the library is paged: sorting or
  filtering the 60 rows that arrived sorts and filters 60 rows, which is neither.

  That required real columns. `cms_media.file` is a `t.fileRef()` (JSON in a TEXT cell) so
  its `filename`, `contentType` and `size` are invisible to `orderBy` and `where`. They are now
  projected onto indexed columns beside it, written where a media row is CREATED and nowhere
  else, so there is one writer and `file` stays the source of truth for serving. SQLite
  generated columns would remove the duplication outright, but the schema DSL cannot declare
  one. Nullable, so an existing store takes a plain `ADD COLUMN`.

  **`cmsMigrations` is new and must be spread into `app.migrations`**: it backfills those
  columns from the JSON that has always held the same values. Forgetting it fails quietly, in
  the way this package's other fragments do: pre-existing rows keep NULL and sort together
  under a name sort. The backfill is one bulk `UPDATE … json_extract(…)`, with an ORM walk as a
  fallback, because nothing in this repo had depended on JSON1 before and DO SQLite is
  Cloudflare's own engine: a missing function must not brick a tenant's boot, which is
  precisely what a data migration's fail-closed contract would otherwise do.

  The `other` bucket needs its own NULL clause, and shipped without one. SQL is three-valued:
  against a NULL `contentType` every `LIKE` is NULL, so `NOT (… OR …)` is NULL rather than
  TRUE and the row is excluded. `other` therefore matched everything except the rows it is
  defined to hold, and a legacy row (the deployment that upgraded and did not spread
  `cmsMigrations`) was invisible under all five chips, findable only by clearing the filter
  and with nothing on screen saying why.

  `sort` and `kind` are a CLOSED vocabulary on the server, never a column name and a direction
  from the client: both compile straight into `ORDER BY` and `WHERE`, so accepting a column
  would hand a caller the ability to order by (and therefore probe) `alt` or `deletedAt`. An
  unrecognised value falls back to the default rather than erroring, so a bookmark outliving a
  rename shows the library. Search matches the filename OR the alt text, since that is the only
  human description a media row carries and "logo" should find the file somebody described as
  one even when the upload was called `IMG_2831.png`; the needle's `%` and `_` are escaped to
  literals by the read engine, which `test/suites/cms.ts` asserts.

- **Media carries taxonomy terms (`@pramen/cms`, `@pramen/cms-editor`).** Files are tagged with
  the SAME vocabularies pages are: `cms_taxonomies` / `cms_terms`, through a new
  `cms_media_terms` junction, so a deployment that declares "Topics" tags a photo with one
  without declaring it twice, and the Taxonomies screen stays the one place a vocabulary is
  edited. `listMediaTerms` / `setMediaTerms` mirror the page pair (set semantics: the panel
  holds the whole selection, and two calls each patching one end of it race into a state
  neither asked for), and `listMedia` gains `term`, which ANDs with `kind` and `q`.

  A second junction rather than one polymorphic `cms_object_terms(objectType, objectId, …)`: a
  polymorphic key cannot carry a real foreign key, and the FKs are what does the work: purging
  a file or deleting a term takes its assignments with it, with no handler remembering to. The
  `where` traversal needs a typed column to join on too; `objectId` would have to be filtered by
  a discriminator the read engine cannot require, so one forgotten `objectType` clause would
  silently mix a page's tags into a media query.

  Filtering by term is a relation traversal compiled to a subquery, so it costs the same page of
  rows as filtering by kind, which is the whole reason the assignments are a junction and not a
  JSON array on the media row. A tag you cannot filter a paged library by is decoration.
  `listCmsCapabilities().mediaTerms` declares it: on an older server the detail panel's Tags
  section would 404 on open and the library's tag filter would send an argument that is silently
  ignored, i.e. a control that visibly does nothing.

  A vocabulary now declares **`appliesTo`** (`["page"]`, `["media"]`, both, or `null` for
  everything), because reusing the page vocabularies wholesale meant offering all of them in
  both places: a photo filed under "Local news", and `getTermTree("category")` filling up with
  terms like "hero" that no page listing will ever use. `listTaxonomies({ target })` narrows to
  it, server-side, so the page panel, the media panel and the write-side guard read one answer
  and cannot disagree.

  It is enforced on the WRITE, not just in the UI. Hiding a vocabulary from a panel without
  refusing the assignment is the `hideI18n` mistake this package already retired once: the
  control disappears, the request does not. And narrowing a vocabulary away from something it is
  still assigned to is refused, on the same grounds the `hierarchical` flag already refuses being
  turned off under nested terms: the assignments would stay stored and returned while
  disappearing from the only panel that could remove them.

  `null` is the un-narrowed state and the reading for every row written before the column
  existed, so an existing vocabulary keeps applying to everything and both stores behave alike.
  Nothing to migrate: a new table is additive, `migrate()` creates it, and `appliesTo` is a
  nullable `ADD COLUMN`.

- **The page editor is rebuilt around a toolbar (`@pramen/cms-editor`).** It opened onto
  three columns of panels with no header, and everything you came to do was somewhere you
  would not look for it.

  **Publishing was behind a tab called "workflow"**: a lowercase ghost button among five that
  read as filter chips, so the point of the screen required knowing that word. The transitions
  now live in a sticky toolbar beside the status they act on: the obvious next move is the
  primary button (Publish on a draft, Approve on one in review, Unpublish on a live page) and
  the rest are in a `⋯` menu. `pageWorkflowActions(status)` is a pure table, so that ORDER is
  asserted rather than read out of a component.

  **There were three save models on one screen**: an unlabelled "Save" on the canvas, an
  identically unlabelled one in the inspector saving the other half, and blocks in between
  autosaving silently. The page's own fields are content, exactly like a block, so they
  autosave on the same 800 ms debounce and the toolbar carries one line of truth about it.
  Title and slug keep an explicit **Save settings**: a slug is the page's URL, and autosaving
  one keystroke at a time would publish `/ab`, `/abo`, `/abou` and race the uniqueness check on
  each. Now disabled until something actually differs.

  **The title appeared three times** (app-bar crumb, a rail card, the inspector) and the status
  twice. The rail card and the inspector's status row are gone, and the editor no longer
  publishes a detail crumb: the toolbar names the page.

  A narrowed rail no longer strands a phone. The narrow look is expressed entirely in
  `md:`-scoped classes, so it exists only at desktop widths, while the choice behind it is
  persisted per browser and travels to every viewport that browser opens. A rail narrowed on a
  laptop came back "narrowed" on a phone, where those classes are inert: the rows kept their
  labels and full width, while the JS gated on the stored choice removed all four group
  headings, and the hairline that stands in for one at 56px is `md:`-only too. One
  undifferentiated column of a dozen rows, with the toggle that would undo it
  `hidden md:inline-flex`: no way back from that viewport. `railIsNarrow(choice, wide)` is
  now the one rule, and JS agrees with the breakpoint instead of ignoring it.

  The media library also stops claiming to be empty when a filter simply matched nothing:
  "No media yet. Upload images…" is a claim about the library, and search/type/tag are all
  narrowings of it. It says "No matches" with a **Clear filters** button instead.

  **The 260px left rail held three lines you could not click**, and is gone. It became an
  outline first, which was the wrong answer to the same question: it is a table of contents for
  a document that is almost never longer than the screen, printing the same region names in the
  same order as the canvas one column away, and its only extra (a block count) is what "is
  this region empty" looks like when you look at it. Its one real service, jumping to a far
  region, is scrolling on a page you are already scrolling. The region headings are sticky
  instead, so on a long page the slot you are editing is always named, which is the
  orientation an outline was standing in for.

  Smaller, in passing: the page-fields heading says "Page fields", because a region is very
  often named `content` and the two headings sat one above the other both reading CONTENT;
  inspector tabs are a real tab strip with written-out labels (a CSS `capitalize` rendered
  "seo" as "Seo"); the back button names its destination, which on a per-type deployment is
  that type's list and not a pooled "Pages" the deployment does not have; and a breadcrumb
  separator no longer leads the trail when a screen publishes a detail crumb from a route no
  nav entry matches.

- **Preview links reach a page you can actually look at (`@pramen/cms-editor`,
  `@pramen/cms-astro`, `example/site`).** Two halves were missing and the feature fell through
  the gap between them.

  The page editor never minted one. `signPagePreview` has existed on the server, tested end to
  end, since preview stopped being a role check, and no editor screen called it, so the only
  way to get a link was to write the RPC by hand. The collection editor has had its button
  since `supports: ["preview"]`; the page half now has the same one, in the Workflow panel.
  It is not keyed to the status, because a published page is exactly what you preview before
  changing it and a draft is exactly what you send for comment.

  And the link opened JSON. The CMS redeems the token itself and answers with the assembled
  draft, because a headless CMS has the content and no idea what it should look like:
  correct for a machine, useless for the stakeholder without an account who a preview link is
  FOR. A host can now declare **`admin.previewUrl`**: a route of its own that the editor sends
  the token to instead. Same seam as `menuHref` and the sitemap's `pageUrl`: the CMS cannot
  know how a deployment routes, so the deployment says. Unset, nothing changes.

  The link it copies is ABSOLUTE. `previewUrl` is normally written as a path, so the
  configured (recommended) path put `/preview?token=…` in the clipboard: dead the moment it
  is pasted into Slack, which is half of what the button is for. The new tab hid it, because a
  blank window opened by the editor inherits its base URL and resolves a relative href
  perfectly well.

  The button OPENS it, in a new tab, and still shows and copies the link: "look at my draft"
  and "send this to someone" are both what it is for, and only one of them ends in the new tab.
  The tab is opened synchronously before the round trip and pointed at the link afterwards,
  because `window.open` called after an `await` has lost the user gesture that authorised it
  and every popup blocker takes it; a blocked one falls back to the revealed link, which is
  still a working answer. A mint that fails now closes the placeholder tab and says why,
  rather than leaving a stray `about:blank` and a button that looked like it did nothing.

  `example/site` ships the other end: `src/pages/preview.astro` redeems the token with
  `client.getPreview(token)` and renders the draft through the SAME `Article.astro` the
  published route uses. The layout was extracted for exactly this reason, since a preview
  drawn by a second copy of the markup is a preview of the copy. It carries a draft banner,
  `noindex`, `no-store`, and answers a forged or expired token with a 404 indistinguishable
  from a missing page, so spraying tokens at it confirms nothing.

  Pages only. A collection row has no canonical URL: the site decides what one looks like, if
  anything, so `signCollectionPreview` keeps pointing at the backend.

- **The screen header stays as the page scrolls, condensed (`@pramen/cms-editor`).** Scrolling a
  media library past the first row used to take the header away, leaving a wall of thumbnails
  with no title and no primary action. Sticky alone would be worse: a 190px banner pinned to
  the top eats a third of the viewport on every scroll, so it condenses to a bar: same panel,
  same artwork, same button, a third of the height. The two near-identical headers that used to
  live one in `components.tsx` and one in `furniture.tsx` are now one `page-header.tsx` with a
  size; a LEAF module, because `components.tsx` already imports from `furniture.tsx` and either
  importing the other would have been a cycle.

  Getting it to stop flickering took three things, and only the third is the real cause.
  Hysteresis (condense above 120px, expand below 16px) because a single threshold toggles on
  trackpad jitter. No transition on the type, because `transition-all` was tweening `font-size`
  56px → 22px, relaying out the panel on every frame, of a STICKY element whose height feeds
  back into the scroll position, while `display` (two stacked lines → one baseline row) cannot
  be tweened and snapped mid-animation anyway. And **`overflow-anchor: none` on the scroller**,
  which is what actually fixed it: condensing removes ~134px of layout ABOVE the viewport, and
  scroll anchoring exists precisely to compensate for that, so the browser silently subtracted
  the same 134px from `scrollY`: a new scroll position feeding the very condition that
  condensed the header, which flips back, restores the height, and gets the offset returned.
  Measured: asking for `scrollY` 121 settled at 17. Hysteresis cannot fix that, since the
  compensation is the same size as the change; the dead band would have to be wider than the
  collapse. Turning anchoring off also removed a second, separate bug: the page yanking by
  134px on the scroll that crossed the threshold.

- **Screen headers are cover panels with generated artwork (`@pramen/cms-editor`).** Six list
  screens whose only difference is a word at the top read as one screen you keep landing on.
  The header is now a panel carrying the title and the primary action over art DERIVED from
  the screen's name: an FNV-1a hash seeds a PRNG, and the PRNG lays out a Truchet field (a
  grid of quarter-circle arcs whose per-tile orientation is the only random thing about it)
  under a colour wash. Same name, same picture, forever; a new collection gets its own without
  anyone drawing one. Nothing to author, nothing to upload, no screen that looks like another.

  Seeded on the header's `lead`, NOT its `em`. `lead` is the screen's NAME ("Media", a
  collection's plural label) and `em` is its STATE ("None yet", "3 files"), and seeding on what is
  displayed would redraw the artwork every time someone uploaded a file, which is the one thing
  a picture meant to make a screen recognisable must never do.

  Two constraints shaped the rest, both from what the art sits under. Line work is
  `currentColor` at low alpha, so it is dark on the light theme and light on the dark one BY
  CONSTRUCTION, which matters specifically because podoba does not redefine its accent tokens
  per theme, and a fixed accent stroke would be near-white mint on white, or near-black blue on
  near-black. Colour therefore arrives as a wash, from a CLOSED list of mid-toned podoba tokens
  rather than a free hue (a free hue puts colours in the chrome that exist nowhere else in the
  product), with its origin pinned to the right half and a `from-surface-card` gradient over
  the left, so 56px type never lands on pattern whatever the seed produced. One inline SVG
  built during render: no dependency, no canvas, no image to load.

- **The header's action is the button, not a pill around it (`@pramen/cms-editor`).** `Cta`,
  a 360px mint pill carrying a sentence ("Let's upload something") wrapped around the actual
  button, is gone from all four list headers. Once the header grew a cover, a saturated pill
  on top of it was a panel inside a panel, two filled surfaces competing for the same corner;
  and the sentence was by then the third telling of one fact, between a title reading "Media /
  None yet" and an empty state reading "No media yet. Upload images to…".

  It was also hiding a bug that only showed on the dark theme: the wrapper filled with
  `brand-green` (#75e7b8) and podoba maps `brand-primary` (what a default `Button` fills with)
  onto that same #75e7b8 in dark. Mint on mint, so the button had no edge and read as a run
  of text. On `surface-card` it has the contrast podoba designed for it, in both themes.

  Media's Upload control became a real `Button` driving a hidden input, replacing a `<label>`
  painted to look like one: the lookalike restated podoba's primary fill by hand, and with the
  wrapper gone the app's two primary actions were visibly different colours in dark:
  `surface-inverted` (cream) there against `brand-primary` (mint) everywhere else.

- **`BootstrapContext` carries `env` (`@pramen/server`).** A boot-time reconciler has no
  request to carry a flag on, so the only gates it had were "always" and "never", which is
  the wrong pair for reference data that belongs in local dev and nowhere else. `env` is the
  same widened bag a handler sees as `ctx.env`, on both boot paths (DO and D1). While
  threading it through, `ensureD1Migrated` now takes `env` instead of the one boolean it used
  to be handed: three call sites each re-deriving `PRAMEN_ALLOW_DESTRUCTIVE === "true"` was
  one place too many for a flag whose whole job is to gate data loss.

- **The example seeds a demo account, so `bun run dev` leads somewhere.** On a fresh store
  there was no way IN: `signup` assigns the `user` role, which no CMS policy accepts, so the
  editor's Setup screen (which asks for a bearer token and nothing else) could only be
  satisfied by hand-signing a JWT with the dev `AUTH_SECRET`. `devUserBootstrap` in
  `example/app.ts` now seeds **`pramen@local` / `pramen-dev`**, gated on `PRAMEN_DEV_SEED`
  (set by `oblaka.ts` for the `local` env only: a known username with a known password is
  exactly the reference data that must never reach a deployment, and `bun run deploy` ships
  the same `app.ts`). It inserts only when the row is ABSENT: `bootstrap` runs every boot, so
  writing the hash unconditionally would reset a changed password on every cold start, and
  the existence check is a SELECT *before* `hashPassword` because PBKDF2 at 100k iterations
  inside `blockConcurrencyWhile` is a multi-second stall in front of the first request.

  Ten characters, not the obvious `pramen`: `login` parses its input with the same
  `parseCreds` `signup` uses, which rejects anything under eight before it ever looks at a
  hash. `example/site` gains `/admin/sign-in` and `admin: { signInUrl }`: the SITE owns the
  sign-in screen, which is what keeps the editor BYO-IdP (it verifies a bearer token and knows
  nothing about how one is obtained), and mirrors how a real deployment does it.
  `tools/dev-token.ts` still mints a token for `/__admin?setup=1`, which is the way in when
  there is no account to sign in as.

- **The editor's icons are Phosphor, regular weight (`@pramen/cms-editor`).** One family,
  chosen for plainness: at 15px in a nav rail an icon has to survive as a silhouette, and
  Phosphor's regular weight is the simplest set that still reads at that size. It replaces two
  half-families that had ended up side by side in a 240px column: podoba's own line set, which
  does not cover a CMS's nouns (no taxonomy, no widget area, no redirect), and the glyphs the
  editor had drawn by hand to fill those gaps. Two sets of hand-fitted curves next to each
  other is the one outcome worse than either.

  Everything the editor draws now comes from `cms-editor/src/icons.tsx`, aliased to names that
  say what a glyph MEANS here rather than what it depicts (`MenuToggleIcon`, `GroupOpenIcon`,
  `NAV_GLYPHS.taxonomies`). That is what keeps the family one decision in one file: changing it
  (or moving it into `@podoba/react`, where it belongs once the design system adopts a set)
  is this module's imports and nothing else, because no call site names a vendor. Costs ~45 KB
  raw in the bundle (each Phosphor module carries all six weights).

  A HOST's own icon stays a separate thing: `collection(..., { icon: "🎓" })` and
  `adminPage(..., { icon: "🚚" })` go into the icon column verbatim. Resolving such a string
  against Phosphor BY NAME is deliberately not offered: a by-name lookup needs the whole
  3000-icon registry in the bundle, which is megabytes to let a deployment name one glyph it
  can already supply directly.

- **The editor mounts at `/__admin`, not `/_pramen/admin` (`@pramen/cms-astro`).** BREAKING for a
  deployed site: the old path stops resolving, so update any bookmark, `signInUrl` target, or
  access rule written against it. The old prefix named the framework in a URL an editor
  bookmarks, types and reads out over the phone, the same mistake `brand` exists to undo, and
  the name of the library the agency happened to build with belongs there no more than it does
  in the wordmark. `__` is the settled "the framework serves this, not you" marker (`/_next`,
  `/_nuxt`, `/_astro`, Cloudflare's `/__scheduled`, and pramen's own `/__migrations`), doubled to
  keep clear of Astro's single-underscore conventions. A leading DOT (`/.admin`) was the shape to
  avoid: dotfile protection is on by default in a great many static hosts, CDNs and reverse
  proxies, so it is a path a share of deployments would simply 404. `.well-known` needed an RFC
  and per-server carve-outs to be reachable, which is the proof rather than the counterexample.
  Still one constant feeding both the injected route pattern and the prefix stamped on the mount
  node, so the router cannot end up mounted where the server does not serve.

### Fixed

- **OIDC sign-in sends the client secret the way the provider expects (`@pramen/auth`).** The
  code exchange always put `client_secret` in the request body (`client_secret_post`). A strict
  provider accepts only the method the client is registered with, and Better Auth from 1.7
  refuses the body secret of a client registered for `client_secret_basic`, its default, with
  `invalid_client`, so sign-in ended in "Sign-in could not be completed". The exchange now reads
  `token_endpoint_auth_methods_supported` from discovery and sends an `Authorization: Basic`
  header (id and secret form-urlencoded before base64, RFC 6749 §2.3.1) when the list includes
  `client_secret_basic` or is absent (the default per OpenID Connect Discovery and RFC 8414),
  with neither the secret nor the id in the body. Only a provider listing `client_secret_post`
  without basic gets the body first. Discovery describes the provider, not how this client is
  registered (Auth0 lists both and enforces one per application), so when the provider answers
  `invalid_client`, or a 401 that names an error or challenges with `WWW-Authenticate` (how some
  providers refuse a client), the exchange tries the other method once. Client authentication is checked
  before the code is redeemed, so that second try can still sign in, and a client registered
  for post keeps working. When the second try succeeds, the isolate keeps that method (one
  refused request per isolate, not per sign-in) and a warning names it. A new
  `tokenEndpointAuthMethod` option pins one method with no second try; an unknown value throws
  at construction, like a bad `sessionTtlSeconds`. A public client (no `clientSecret`) is unchanged. A refused exchange now
  logs the method, the provider's `error_description` next to its `error` (capped, control,
  format and separator characters replaced, joiners kept) and, after a second try, both answers.

- **The editor no longer leaves a blank page in a browser without the Navigation API
  (`@pramen/cms-editor`).** Safari before 26.2 (and every browser on iOS/iPadOS before 26.2)
  has no Navigation API, so buzola's browser adapter threw as the router was built and the
  editor rendered nothing after sign-in. It now checks with buzola's `isNavigationApiSupported()`
  before anything else, loads no panel bundles, and shows a notice in the editor's language
  (Czech or English) saying what to update or which browser to use. The editor builds its own
  router (scoped adapter, `basePath`), so `BuzolaProvider`'s `unsupportedBrowser` notice does
  not apply to it.

- **Video would not play in Safari, nor seek anywhere (`@pramen/server`).** Both `/media/` and
  the signed `/files/download` answered every request with the whole object and a 200, and
  Safari will not play a video unless `Range: bytes=0-1` comes back as a 206. Both routes now
  go through one `serveObject` and serve single byte ranges, for GET and HEAD: a 206 with
  `content-range`, a 416 for a start past the end, `accept-ranges: bytes` and the object's
  `etag` always. A ranged GET is one store operation: `StorageAdapter.get` takes an optional
  `{ range }` in `R2Range` form (`RangeRequest`, parsed by the exported `parseRangeHeader`),
  resolves it against the size it reads anyway, reports what it actually read in
  `GetResult.range`, and throws `RangeNotSatisfiable` for a start past the end. `If-Range` is
  compared strongly (a weak validator never matches) against the etag of the same read as the
  bytes, so an overwrite in between cannot splice a new version onto old bytes. A HEAD is
  answered from `head()` alone. On `/media/` a whole object stays publicly immutable and a 206
  is `private`, so a shared cache keyed by URL cannot keep two bytes as the object; a signed
  download sets no `cache-control` either way, so a ranged read cannot outlive its token or the
  file's deletion in the browser cache. An adapter that ignores the range still works (200,
  whole object), and one that slices without reporting it gets a 200 with no `content-length`
  and `no-store`. Range numbers past `MAX_SAFE_INTEGER` are bounded instead of reaching R2 as
  floats, R2's own invalid-range error is retried with the range clamped, and a store failure on
  `/media/` is a JSON 500 rather than an exception out of the Worker. A zero-length object is a
  200 whatever the range. `HeadResult` gains an optional `etag`.
- **Reordering blocks by drag and drop was unreliable (`@pramen/cms-editor`).** Editors
  reported it "sometimes working, sometimes not", and three things added up to that. A drop in
  the gap between two cards did nothing, because only a card was a target. The ring on the
  hovered card could not say whether the block would land above or below it, which depended on
  the drag's direction. And the cards stayed in their old order until the save and a full
  reload were back, so on a real network a drop looked like it had not taken. A drag now
  targets the gap: a card hands over the gap above or below it by which half the pointer is
  in, the gaps are targets of their own, and a line marks where the block will land. The cards
  move the moment it is dropped (and on the ↑/↓ buttons), and go back if the save fails. The
  window scrolls when a block is dragged near its top or bottom edge, below the sticky chrome,
  where the browser's own autoscroll never starts. The ⠿ handle is visible at rest, the whole
  card header is a handle too, and the drag image is that header rather than the whole card,
  which on an expanded card covered the gaps it was being dropped into. A card is a drop target
  only while a block is dragged, so it no longer swallows other drags.
- **OIDC `returnTo` open redirect (`@pramen/auth`).** `/\evil.com` passed the
  path check and browsers resolve it to `//evil.com`. `returnTo` is now resolved against a
  placeholder origin and dropped unless it stays there; backslashes and control characters are
  refused outright.
- **The dashboard split collections that have no drafts (`@pramen/cms-theme-gs`).** Every
  collection tile read "Published 3 · drafts 1", including plain tables whose rows carry no
  status, which then read "Published 0 · drafts 0" under a count of rows that were all current.
  `loadCollectionStat(api, collection)` now takes the collection's `CollectionMeta`, or a bare
  slug it looks up with `listCollections`, so a hand-wired tile gets the same answer as the
  theme's own instead of a wrong default (the positional `labels` argument is gone; it comes
  from the meta). A collection with `supports: ["drafts"]`, or with its own `status` field
  holding `published`/`draft`, keeps the split; the rest say "No drafts, saved changes apply at
  once", which deliberately claims nothing about the website, since public visibility is the
  app's ACL. `collectionList` (`@pramen/cms`) takes a `select` like `listPages`, and the tile
  reads only `status` or the id column rather than paging whole rows over RPC (GitHub #22). A
  meta without `supports` (an older server) still reads whole rows and decides from the data.
  Found on abtsmolen, whose tags, people and references are such tables and which had to
  replace the `home` slot to say so.

- **`buildEditor({ styles })` failed on a relative path (`@pramen/cms-editor`).** Every other
  path the function takes is read from the working directory, and so was this one, but Tailwind
  is spawned with the stylesheet's own directory as its cwd and looked for the relative path a
  second time from there: "input file does not exist" for a file that was right there. The entry
  is resolved to an absolute path first now.

- **Lists said "None yet" before they had asked (`@pramen/cms-editor`).** Every list screen
  held its rows as an empty array and read the header from its length, so "the first fetch
  has not landed", "it landed with nothing" and "it failed" all rendered the same: "None
  yet", "0 menus", "No users yet. Invite someone". A slow network looked like an empty media
  library and a 500 looked like a fresh install, with the empty-state copy sitting under the
  error banner and contradicting it. The one consumer that rebuilds this editor patched
  `mediaReady` / `usersReady` flags into our source to tell them apart.

  The paged lists (pages, collection rows, media, users, the media picker) now go through
  one `usePagedList` hook over a pure reducer (`list-state.tsx`), and the header comes from
  `listSummary`: "Loading…" until the first page of the current query lands, the count
  after, and "Not loaded" plus a "Try again" line if it never did. A reload after an upload or
  a create keeps the count on screen until the new one is known, and a failed "Load more"
  leaves the rows already shown alone. The furniture lists (menus, redirects, vocabularies,
  widget areas) already kept `null` for "not answered" and then threw it away on the error
  path by setting `[]`; they keep it now. The types overview, the page's History tab, the
  term tree and the menu / vocabulary / widget-area editors, which showed "Loading…" forever
  after a failed fetch, say so and offer a retry.

  Two more of the same kind. A late answer to an earlier query no longer lands on top of the
  current one: the media library's debounced search (and its filters) and the reference
  picker's search could show the results for "ab" under "abc". And the `/collections/:slug`
  and `/apps/:slug` routes told "still loading" from "unknown slug" by `length === 0`, so on
  a deployment with no collections (or a session that may open no admin page) a stale link
  said "Loading…" forever; the app context now carries `collectionsReady` and
  `adminPagesReady` for them.

- **Lists could not go past their first page in two places (`@pramen/cms-editor`).** The
  media picker called `listMedia()` bare, which the server caps at 50: in a larger library
  the older files could not be put into a field at all. The users screen asked for 200 and
  had no way past them, and called that many "200 accounts". Both page now, with "Load more".

- **Things you could click but not reach from the keyboard (`@pramen/cms-editor`).** The
  media picker's files, the media library's tiles, and the rows of the page, collection,
  menu, vocabulary, widget-area and types lists were `<div onClick>`: invisible to Tab and
  announced as plain text, so with a keyboard you could open the picker and then do nothing
  in it. They are buttons now, with a `focus-visible` ring (`ROW_BUTTON` / `TILE_BUTTON` in
  `chrome.ts`), so Enter and Space work with no key handling of ours. The roles pills on the
  users screen (the only way to edit someone's roles) are a button too, and the content-type
  cards in the create-page dialog carry `aria-pressed`, since which one was chosen was said by
  a border colour alone.

- **The two pickers were the only hand-assembled dialogs (`@pramen/cms-editor`).** The media
  picker and the reference picker were built from `ModalOverlay` + `ModalSurface` +
  `ModalDialog` + a `Heading`, which podoba keeps for edge-to-edge compositions, so they had
  no ✕, no labelling title slot and their own max-widths (680px / 560px). They are on the
  composed `Dialog` now (`size="lg"` / `"md"`), like every other modal in the editor; the
  reference picker's search box works as before.

- **Every dialog names its close button (`@pramen/cms-editor`).** podoba defaults
  `closeLabel` to "Close", which is a string no translation can reach. The editor's dialogs
  now pass it explicitly from `COMMON_COPY` (`copy.ts`), a small table of the words more than
  one screen says (close, loading, not loaded, try again, load more), grouped so the i18n
  pass has one place to lift them from.

- **Smaller ones found on the way (`@pramen/cms-editor`).** "Create" in the create-page
  dialog stayed pressable while `createPage` was in flight, so a double click filed the page
  twice. Media thumbnails (the original files) load lazily, so opening the library or the
  picker no longer downloads a full page of originals up front.

- **One `media` field holding something other than an id took down the whole page editor
  (`@pramen/cms-editor`).** `MediaField` rendered the raw stored value as the fallback for a
  missing filename. React refuses an object as a child, so a field holding
  `{ url, alt }` (the shape `getPage` RESOLVES a media id into for the site to render, and
  the shape a seeding script or an import naturally writes) threw straight through the
  router's error boundary: `Route error: Objects are not valid as a React child`, no fields,
  no blocks, no toolbar. The whole `/pages/:id` route, for every page holding one.

  What made it hard to see is that the SITE was fine. It reads the resolved shape by design,
  so the affected pages rendered their images perfectly to visitors while being unopenable to
  the person who wanted to change them; the crash named neither the page nor the field, and
  the only way back in was editing the database.

  The value is now narrowed once, in `mediaFieldValue`, and the component only ever sees
  strings: a non-empty string is an id to look up, anything else is not, and an unrecognised
  object shows what it points at (its `url`) instead of reading as an empty field: the
  image is usually still live on the site, and "empty" sends an editor looking for a picture
  that is not missing. `clear` is offered whenever there is ANY value, not just a valid id:
  the picker cannot represent one of these, so clearing it is how an editor repairs the field
  from inside the editor rather than from the database, and that now includes a bare `42` or
  `true`, which used to read as an empty field with no clear button, i.e. as nothing wrong at
  all. The field's declared type is not taken as evidence about the column's contents
  anywhere, and the cast at the call site is gone too.

  The RESOLVED shape is not merely tolerated but repaired: `getPage` builds it as
  `{ id, key, url, alt, … }`, so it still carries the id it was resolved from. That id is read
  back, the field resolves and renders normally (thumbnail, filename and all) and the next
  save writes the bare id, so the round trip undoes itself instead of costing a clear and a
  manual re-pick.

  **Opening the page was only half of it (`@pramen/cms`).** The editor autosaves the WHOLE
  fields bag, so a block holding one of these values sent it back on an edit to any other
  field, and `validateFields` rejected it: `field 'image' must be a media id (string)`, naming
  a field the editor never touched, on every save, forever. Editing the heading of an affected
  block was impossible until someone guessed that a media field displaying a perfectly good
  url was the culprit and cleared it. A stored non-id value is now tolerated when the incoming
  value is exactly what is already in the row: the same `legacyBaseline` carve-out `richtext`
  has, except by VALUE rather than by `===`, since this one is an object that has been through
  JSON and reference equality could never hold. A caller still cannot introduce a new non-id
  value, and with no baseline the strict check is unchanged.

  Also fixed while here: the `getMedia` lookup had no stale-response guard, so picking one
  asset and quickly picking another could leave the first one's thumbnail and filename on
  screen against the second one's stored value, with nothing left to re-trigger the fetch.

- **The D1 store's Worker boot could wedge an isolate for its lifetime (`@pramen/server`,
  #51).** After some deploys a share of fetch invocations hung at 0–1 ms CPU until the caller
  gave up, before reaching any handler, while crons on the same Worker stayed healthy and a
  redeploy of the identical commit cleared it. The cause was the once-per-isolate D1 boot
  (migrate → data migrations → outbox → bootstrap) memoized as a bare promise shared by every
  request. Async work belongs to the invocation that starts it: when the first request after a
  deploy carrying a table rebuild legitimately ran past the caller's ceiling and the caller
  disconnected, the runtime canceled that invocation's pending I/O, and a promise chained on
  canceled I/O never settles. Not rejects; never settles. So the `.catch` meant to clear the
  memo never ran, and every later request in that isolate awaited it for as long as its own
  caller allowed. Crons ran in another isolate; the ~54 % was the share of traffic routed to
  the wedged one; a redeploy discarded every isolate.

  Two defenses now, both needed. The invocation that starts the boot puts it under
  `ctx.waitUntil`, so a disconnecting caller no longer cancels a boot everyone else is waiting
  on (the `scheduled` entry now receives and passes `ctx` too). And awaiters no longer trust a
  shared boot unconditionally: the boot reports progress on every statement, and one that has
  made none for 30 s (the platform's `waitUntil` cap, measured from the last statement so a
  slow-but-live rebuild is never mistaken for a dead one) is treated as orphaned: the next
  awaiter, arriving or already waiting, starts a fresh boot in its own invocation and logs a
  warning. An isolate can now be wedged for at most 30 s, never for its lifetime; every boot
  step already tolerated a second runner (lease-claimed ledger, diff-based migrate, upsert
  bootstrap), so a false positive costs a redundant boot, not correctness. `SharedBoot` +
  `observeDriver` in `runtime/boot.ts`, platform-agnostic and unit-tested.

## [0.0.59] - 2026-09-02

### Added

- **Mailgun as a `ctx.mail` transport (`@pramen/server`).** Cloudflare Email Sending
  needs no API key, but it can only send FROM a domain that is a zone in the same
  account. `MAILGUN_API_KEY` + `MAILGUN_DOMAIN` + `MAIL_FROM` now selects Mailgun
  instead, with `MAILGUN_API_BASE` for the EU region (the two regions are separate
  deployments and a key from one 401s against the other).

  It slots into the existing adapter seam, so no handler changes. Mailgun outranks the
  `EMAIL` binding when both are present: the binding tends to exist because the
  infrastructure declares it, whereas an API key is only ever there because somebody put
  it there. A half-configured Mailgun (key but no domain) falls through to the next
  transport rather than sending nowhere, and a non-2xx throws, carrying Mailgun's own
  reason, never the key, so the outbox retries and then dead-letters visibly instead of
  turning a bounced sign-in link into silence.

## [0.0.58] - 2026-09-02

### Fixed

- **Live subscriptions died when the Durable Object hibernated (`@pramen/server`).** The DO
  holds subscriptions in memory, keyed by socket, because the WS attachment is capped at
  ~2 KB and a full set does not fit. Hibernation dropped that map, but left the socket
  OPEN. So the client saw no close, never replayed, and the DO went on broadcasting to a
  socket it no longer believed was subscribed to anything: every push silently dropped,
  for the life of the tab, with the connection reading healthy the whole time. Only a
  reload brought updates back. `protocol.ts` even described a `Subscription` as "persisted
  on the socket so it survives DO hibernation", which was the intent and never the code.

  The map still lives in memory, but a one-bit `subscribed` marker now rides the
  attachment (the one thing that survives) so a woken DO can tell "subscribed to
  nothing" apart from "subscriptions lost", which until now read identically. On noticing
  the loss the DO closes the socket (4410), and the client's existing reconnect-and-replay
  does the rest. Verified against a live app on workerd: after a 20 s idle the socket
  closed 4410 and an unmodified `@pramen/client` reconnected and received the push it
  would otherwise never have seen.

## [Shipped in 0.0.57, recorded late]

### Fixed

- **An EMPTY `contentType` slug listed every type's pages (`@pramen/cms`).** The narrowing
  branch was picked with a falsy check while the validator three lines below deliberately let
  `""` through: the exact inverse of the rule the handler documents, and reachable, because
  a content type's slug is caller-supplied and nothing rejected an empty one. An empty slug is
  now an ordinary unmatchable slug (nothing), and `createContentType`/`updateContentType`
  refuse an empty `slug`/`name` outright: a type with an empty slug also got a tab that could
  not be reached (`/types/` drops the empty segment and matches no route) and, sorting first,
  could leave `/` permanently blank.

- **`listPages` was open to anonymous callers (`@pramen/cms`).** It is now viewer-gated, like
  every comparable read in the same factory. The rows are full page records: schedule stamps,
  the revision pointer, the whole `fields` bag, every SEO column, which is the editing
  surface; `listPublishedPages` remains this file's deliberate public projection and is still
  anonymous. (Pre-existing: the handler had no options object at all before it grew one.)

- **The page editor could not open a page its own list had just shown (`@pramen/cms`,
  `@pramen/cms-editor`).** `/pages/:id` resolved the id against a pooled, capped `listPages`,
  so once another type had enough newer pages to fill that page of results, clicking a row in
  a type's tab landed on "Page not found." There is now a `getPageById` handler (viewer-gated,
  row-ACL'd) and the editor uses it.

- **The create modal kept filing pages under the previous tab's type (`@pramen/cms-editor`).**
  Its `typeId` was seeded from the screen once at mount and never re-synced, and the picker is
  hidden on a type-scoped list, so opening "+ New page" on one type's tab and navigating to
  another's (history navigation is not blocked by the modal overlay, and the component instance
  survives it) filed the page under the type you left, with nothing on screen saying so. It
  re-syncs now, and the modal names the type it is filing under.

- **A content type whose slug needs URL encoding never lit its tab (`@pramen/cms-editor`).**
  The active slug was read from the percent-ENCODED pathname and compared against the raw slug,
  so `články` routed correctly to a tab bar with nothing lit. The segment is decoded before
  comparison. Routing itself was never affected.

- **`/` painted the pooled list before redirecting away from it (`@pramen/cms-editor`).** The
  split was derived from a content-type list that starts empty and arrives async, so every cold
  load of the landing route (and of the wordmark) fetched and rendered the exact screen the
  split exists to retire, then flipped. "Not answered yet" is now distinct from "this
  deployment has one type", and the redirect and the render bail are gated on one condition
  rather than two that could disagree and leave `/` blank.

- **A failed `listContentTypes` showed "Loading…" forever (`@pramen/cms-editor`).** A 5xx (or
  a session whose role cannot call it at all) was swallowed into the same empty array as "not
  loaded yet", so `/types/:slug` sat on a loading state over data it already had, with the way
  back suppressed for the same reason. The failure is recorded and the screen offers a retry.

- **Rows from the previous type sat under the new type's heading (`@pramen/cms-editor`).** The
  per-type fetch neither cleared the list nor cancelled in flight, and the router renders the
  same component instance across a params-only change, so switching tabs showed the old type's
  pages under the new type's name until the fetch landed, and permanently if it failed.

- **The page list reported the server's cap as a total (`@pramen/cms`, `@pramen/cms-editor`).**
  `listPages` capped at 100 with no way to ask for more, and the header printed that count as
  "N total": a deployment with 400 articles read as having 100, with the other 300 unreachable
  from the editor. The handler takes `limit`/`offset` (default 100, ceiling 500) and the list
  pages with a "Load more" button and an `N+` count, exactly as collection lists already did.

- **An older CMS made every type tab show every type's pages (`@pramen/cms`,
  `@pramen/cms-editor`).** An unknown input key is passed through, not rejected, so a
  pre-`contentType` server accepted the argument and answered with the pooled list: N tabs each
  claiming one type and showing all of them, with "New page" from any of them stamping that
  tab's type. `listCmsCapabilities` now declares `pagesByType`, and the editor renders the split
  only when the server says so, the same declared-not-inferred rule as `locales`.

- **`cmsLoader` filtered an already-truncated list in JS (`@pramen/cms-astro`, `@pramen/cms`).**
  It fetched every published page (capped at 5000) and narrowed by content type and locale
  client-side, the very pattern the per-type page list exists to avoid. With
  `collections: "auto"` generating one collection per type, each re-fetched the same capped
  rows and silently lost the tail of its own type past the cap, build still green.
  `listPublishedPages` now takes `contentType`/`locale` and narrows server-side.

- **A slug collision never named the type holding the slug (`@pramen/cms`).** Slugs are unique
  per locale ACROSS content types, so with the editor listing one type per tab the colliding
  page is usually one the caller cannot see: "slug 'about' already exists for locale 'en'",
  raised against a list visibly containing no such row. Both the live and the trashed variant
  now name the owning content type and say the constraint is global.

- **Adding an input parser to `listPages` narrowed what the ACL saw (`@pramen/cms`).** Dispatch
  hands the PARSED input to `Db` as the value `$input("path")` policy markers resolve against,
  and the parser rebuilt a fresh object holding only the keys it knew, so a host scoping
  `cms_pages` with a capability key had that scope silently collapse to nothing. Both page
  listings now spread the raw input rather than rebuilding it.

- **`/types/:slug` ignored `hidePages` (`@pramen/cms-editor`).** A deployment that hides the
  block/page builder entirely still served it to anyone who typed the URL or followed a stale
  link. The flag is read in one place now, shared by the nav, the landing redirect and this
  route.

- **"A deployment with a single type is untouched" was not true (`@pramen/cms-editor`).** 0.0.55
  said so, but the pooled list's own wording changed for everyone: "N pages total" became
  "N entries total" and "No pages yet." became "No entries yet.", unscoped by the split. It also
  put the collections vocabulary on a page screen, so a type-scoped list read "Article" /
  "No entries yet" / "+ New page" / "Create a new page": three vocabularies at once. The
  wording is back to "pages" throughout; the type's `name` heads the screen and is never bent
  into a noun phrase, since it is a label a host writes and is often already plural.

- **"← all pages" from the editor landed in another type's list (`@pramen/cms-editor`).** Every
  way back targeted `/`, which on a split deployment redirects to whichever type sorts first by
  name, and `replace`s the history entry, so Back could not undo it. The page editor returns to
  its own page's type.

### Added

- **`listPages` takes `limit`/`offset` and `select` (`@pramen/cms`).** The handler caps its
  result, so without paging a caller cannot tell a full first page from the whole table, and
  the editor's header printed the cap as if it were the total. `limit`/`offset` page the list
  (default 100, ceiling 500); `select` projects it to the columns a list screen actually
  renders, instead of pulling the widest row in the CMS over RPC (the D1 shape from #22). The
  `contentType` slug added in 0.0.55 is now resolved by traversing the `type` relation the
  schema already declares: one query rather than two, no throw for a caller who may read
  pages but not content types, and `cms_pages.typeId` is indexed to serve it.

- **`listPublishedPages` takes `contentType` and `locale` (`@pramen/cms`).** Same argument, the
  public half: `@pramen/cms-astro`'s `cmsLoader` passes them so each generated collection asks
  the server for its own type instead of narrowing one capped fetch after the fact.

- **`getPageById` (`@pramen/cms`).** One page, wide, by id: what the editor opens `/pages/:id`
  with. Viewer-gated and row-ACL'd like every other read.

## [0.0.56] - 2026-09-01

### Fixed

- **A token the server won't accept now ends the session (`@pramen/cms-editor`).** The editor
  decided it was signed in from the token's own `exp` claim, parsed client-side, which covers
  exactly one way to stop being signed in. Every other way (the signing secret rotated, the
  account deleted or deactivated, the token revoked onto the denylist, a stored token from an
  older deployment) leaves an unexpired `exp` on a token the server resolves to nobody. And
  anonymous is not an error in pramen (the ACL answers it) so the editor mounted and rendered
  a shell that looked signed in and was empty: `listContentTypes` and `listBlockTypes` 403 into
  swallowed catches, so the tabs collapsed to the pre-types default and the Users tab vanished,
  and the page list showed only what the public can read. No error banner, nothing to click, no
  way back to sign-in. `me` (the one call that asks the server who it thinks you are) now
  hands off to the sign-in page (or the Setup screen) when it resolves to no identity. A call
  that THROWS does not: a network blip must not sign anyone out. A signed-in user with no roles
  yet is a session, and stays in the editor with the access-denied banner rather than looping
  through sign-in.

## [0.0.55] - 2026-09-01

### Added

- **Each content type gets its own tab and its own list (`@pramen/cms-editor`,
  `@pramen/cms`).** A deployment declaring two content types (pages AND articles, say)
  pooled both into a single "Pages" list: one column, one row shape, and nothing but the slug
  to tell a landing page from a news item. With more than one type the topbar now shows a tab
  per type (labelled with the type's own `name`) pointing at `/types/:slug`, `/` hands off to
  the first of them, and the create modal opens on the type whose list you are standing in
  instead of asking again. A deployment with a single type is untouched: it keeps the plain
  "Pages" tab, because there is nothing there to separate.

  > The last sentence overstated it: the pooled list's own wording changed for every
  > deployment, single-type ones included. Corrected in the next release.

- **`listPages` takes an optional `contentType` slug (`@pramen/cms`).** The filtering has to
  happen on the server: the handler caps at 100 rows, so an editor narrowing a pooled fetch
  would be narrowing an already-truncated list and would quietly lose the tail of every type
  past that cap. An unknown slug returns nothing rather than falling back to everything: a
  renamed type must not make every article surface under a tab that no longer matches it.
  Omitting the input is unchanged behaviour.

## [0.0.54] - 2026-08-31

### Fixed

- **`extraNav`'s `target: "_self"` decided on the wrong URL (`@pramen/cms-editor`).** The
  check resolved the href against `window.location.origin`, but a browser resolves
  `<a href>` against the current DOCUMENT, so a relative href like `curate` from
  `/_pramen/admin/pages/abc` was judged off-prefix (same tab) while the browser navigated to
  `/_pramen/admin/pages/curate`, which is IN-prefix, straight onto the in-app 404 the check
  exists to prevent. `?tab=x` and `#top` failed the same way. The document URL is now a
  parameter, so the decision is made about the navigation that will actually happen.

- **`_self` no longer discards unsaved edits silently.** A same-tab link is a real
  cross-document navigation, but the links were deliberately exempt from the topbar's
  unsaved-changes guard on the reasoning that they "leave nothing behind", true only while
  they always opened a new tab. `CollectionEditor` registers no `beforeunload` either, so a
  half-filled collection form was lost with no prompt of any kind. Same-tab links now run the
  guard.

- **`rel="noreferrer"` is kept on same-tab links.** Only `target` and `noopener` are
  branch-specific; dropping `rel` entirely handed the destination the full admin deep-link
  URL (`/_pramen/admin/pages/<id>`) as `Referer`.

- **The scheme and the origin are checked, not just the path.** `new URL` parses
  `javascript:` and `data:` happily, and their `pathname` fails any containment test, so they
  took the same-tab branch and shed the `rel` that had confined them. A cross-origin href was
  likewise judged only on its path.

- **`_self` now works for a cross-origin tool on a root-mounted editor.** The old `!basePath`
  test refused it, though the catch-all can only claim same-origin paths, so the one
  configuration that is provably safe unmounted was the one denied.

- **A mount path is restricted to characters that survive URL parsing.** Every comparison
  against it (here and in buzola's own `stripBasePath`) is a raw `startsWith` against a
  percent-ENCODED `pathname`, so a mount of `/správa` could never match `/spr%C3%A1va/…` and
  every in-prefix URL read as off-prefix. The admitted set is now derived from the parser.

### Changed

- **`scopeToBasePath` spreads the adapter instead of listing its methods**, so a member added
  by a future `@buzola/router` is forwarded rather than silently dropped, which matters for
  the planned bump past `^0.0.12`. Adding the same handler twice is now a no-op instead of
  orphaning a wrapper that could never be removed.
- **`opensInSameTab` moved into `mount.ts`** and the test imports it. The test previously
  re-implemented the predicate under a "mirrors" comment, and the copy carried the same
  resolution bug: six green tests that said nothing about the shipped code.
- **`target` is documented** in both READMEs and the CMS guide; it had appeared in none.

## [0.0.53] - 2026-08-30

### Added

- **The CMS editor is served by your Astro site (`@pramen/cms-astro`, `@pramen/cms-editor`).**
  `pramenCms({ backend, admin: true })` injects one catch-all route at `/_pramen/admin`, and
  that route renders the editor's shell. The editor stops being something you deploy beside
  the site and becomes part of it: no `dist/` to copy, no SPA-fallback rewrite to configure,
  no second hostname for it, and no Setup screen asking for a URL the server already knows:
  the shell declares the backend, so the first screen asks for a JWT and nothing else.
  (It moves where the editor is served, not where the API is: RPC still goes to
  `backend.url`, so a CMS on its own Worker still needs `CORS_ORIGINS`.)

  This is the `basePath` idea from the previous commit, done at the level where it works.
  The problem with a browser-side prefix alone was the shell: a baked `index.html` can only
  reference `/editor.js` root-absolute, so the one deployment shape the option existed for
  was the one shape it could not boot in. Handing the shell to the host solves the asset
  paths (its bundler emits and fingerprints them), the deep links (every view is a real
  server route) and the configuration (typed options rendered into the page) at once.

  `admin` also carries the editor's own configuration (`brand`, `signInUrl`, `hidePages`,
  `extraNav`) replacing the hand-edited `/config.js`. `@pramen/cms-editor` is an optional
  peer dependency; omit `admin` and nothing is injected.

- **An example Astro site (`example/site`), which is also the test.** It reads the example
  CMS backend and serves its editor from the same origin: the whole wiring is one
  `pramenCms()` call. `test/astro-site.test.ts` builds it against a stub CMS, boots the
  output with `@astrojs/node` and asserts what only a real build can show: that the site's
  bundler emitted `editor.js`/`editor.css` at URLs the shell reaches, that a deep link like
  `/_pramen/admin/pages/abc` is served by the server rather than a rewrite, that the shell
  carries the mount prefix and the declared backend, and that it is sent `private, no-store`.

  It also runs **`astro check`**: the only thing in this repo that type-checks `.astro`
  files. It lives in the test rather than in `bun run typecheck` because it syncs before it
  checks, which runs the content loaders and so needs a reachable CMS.

- **Navigation is scoped to the mount (`@pramen/cms-editor`).** `_404.tsx` registers the
  catch-all `/:__notFound+`, so buzola's `Router.start()` matched (and intercepted) every
  same-origin path. At the origin root that was right; co-hosted it was not, and a click on
  the host site's own `/blog` would have been cancelled and rendered the editor's "Nothing
  lives here" with the address bar still reading `/blog`. `scopeToBasePath` filters the
  navigation adapter, so off-prefix navigations never reach the router and the browser
  handles them. Containment is anchored at a segment boundary, so a prefix of `/cms` does
  not claim the host's `/cmsmedia`.

### Fixed

- **`RichText.astro` could not be compiled by Astro (`@pramen/cms-astro`).** The heading case
  computed its level inline in the template, and Astro's compiler scans a template expression
  for markup, so `attrs.level <= 6` was read as the start of a tag and failed the build
  outright (`Unable to assign attributes when using <> Fragment shorthand syntax`). The
  comparison moved to the frontmatter, where it is plain TypeScript. Found by the new example
  site, which is the first thing in this repo to put these components through `astro build`.

### Changed

- **`@pramen/cms-editor` builds two files, not a site.** `dist/editor.js` +
  `dist/editor.css`, both stably named and exported from the package; `index.html`,
  `config.js` and the separate `fonts.css` + `fonts/` are gone. The web font is inlined into
  the stylesheet, so it is one self-contained asset wherever a host's bundler re-hosts it.
  `bun run --cwd packages/cms-editor dev` still previews at <http://localhost:5175>, now from
  a shell it synthesizes rather than a file it ships.
- **The editor renders in NC Fontina.** Merging the two stylesheets settled an ordering bug:
  `index.html` linked `fonts.css` *before* `app.css`, and both declare `--font-sans` on
  `:root`, so the bundled font was downloaded and then never used. The font block now comes
  last, which is what `@podoba/tokens/fonts.css` documents.
- **A declared backend is not remembered by the browser.** With a shell that declares one,
  `baseUrl`/`tenant` come from the server on every load and only the session token is read
  from `localStorage`: a stale url from an earlier deployment can no longer outlive it.

### Removed

- **`window.PRAMEN_CMS_EDITOR.basePath`, reverted before release.** It landed after the
  0.0.52 tag and is gone again here, so no released version ever carried it.

  The idea survives; the level was wrong. A browser-side prefix cannot work while the editor
  ships its own `index.html`, because that shell can only reference `/editor.js`
  root-absolute: the one deployment shape the option existed for was the one shape it could
  not boot in. The mount prefix is now the constant the route was injected at, stamped onto
  the mount node by the same code that injected it, so a router mounted where the server
  does not serve is not a state that can be reached.

## [0.0.52] - 2026-08-30

### Added

- **OIDC login (`@pramen/auth`).** `createOidcAuth({ issuer, clientId, clientSecret, redirectUri,
  successRedirect })` adds the authorization-code + PKCE flow as pre-auth routes: discovery via
  `/.well-known/openid-configuration`, `state` + `nonce` held in KV and consumed
  read-and-delete, and the ID token verified through the same `JwksStrategy` the Worker uses,
  plus a nonce match binding it to the request that started it.

  It mints a **pramen session**, not a passthrough of the provider's token, and that is what
  keeps `refreshSession`, the KV revocation denylist and role-in-token ACL working, instead
  of putting role resolution on every request's hot path. The session arrives in the
  redirect's URL **fragment**, which is never sent to a server.

  Roles differ per provider and getting them wrong fails silently as "everyone has no
  roles": Entra puts them in a top-level `roles` claim, Auth0/Okta in a namespaced one,
  Google Workspace ships none. So `mapRoles(claims)` makes the IdP authoritative where there
  is something to read (removals included); otherwise roles live on the user's row.

  Accounts key on the **verified** email by default, so an OIDC login lands on the same row
  as a magic-link or password login. An unverified address is refused rather than trusted or
  silently keyed on `sub`: a provider allowing arbitrary addresses would otherwise be a
  takeover path into an existing account. `accountKey: "sub"` namespaces by issuer instead.

  The verify-only path is unchanged: a frontend that already holds an IdP token still needs
  only `JWKS_URL`.

- **`ctx.callPrivileged` works on the D1 store.** A pre-auth route has no `ctx.db` and
  reached handlers by forwarding to a Durable Object, so everything built on such a route (
  signed preview links, the sitemap) was DO-only, and `@pramen/cms` had to refuse to mint
  preview links on D1 rather than hand out one that could never be redeemed. On D1 the
  engine runs in the Worker, so it now dispatches locally, through one shared `dispatchD1`
  that the request path uses too (migration, bootstrap, the multi-tenant guard and the
  outbox drain cannot drift between them).

  This is what makes D1 a first-class CMS store, and D1 is the only store that can live
  inside an Astro site's Worker, because it is a binding while a DO must be exported from
  the worker entry.

- **`pramenCms()`: an Astro integration for `@pramen/cms-astro`** (closes #35). One entry in
  `integrations` configures the backend; a `pramen:cms` virtual module exports the client,
  a bound `resolve()` and the generated collections, with types injected. `collections:
  "auto"` reads the store's content types at config time via a new public
  `listPublicContentTypes` (slug + name only) and **fails the build** if the CMS is
  unreachable, because zero collections would deploy an empty site green.

  Astro has no API for an integration to define content collections, so a site re-exports
  once: `export { collections } from "pramen:cms"`.

- **CMS locales are declared, not inferred.** `createCmsHandlers({ locales: ["cs", "en"] })`
  and `listCmsCapabilities`, the pages-side counterpart to a collection's `supports: [...]`.
  One locale means monolingual: no i18n chrome, and `locale` comes off the wire entirely so
  nothing can overwrite a field the editor no longer shows. `locales[0]` is the default
  stamp, derived rather than a second option that can disagree. Deliberately not inferred
  from the data: `createTranslation` is reachable only from the panel that would be hidden,
  so "show i18n once a second locale exists" could never become true.

- **A host-configurable wordmark in `@pramen/cms-editor`.** The editor ships as a package an
  agency installs for a client, so `brand: { name, suffix }` in `/config.js` replaces
  "pramen · cms" in the topbar, on the Setup screen and in the browser tab. Configuring
  nothing renders exactly as before.

### Fixed

- **A failed mutation on D1 now says it was partially applied.** D1 has no interactive
  transactions, so `transaction(fn)` runs `fn` as-is and a mutation that throws midway keeps
  what it wrote. That is unavoidable: pramen mutations interleave reads, writes, `RETURNING`
  and trigger-into-outbox, and `batch()` cannot read mid-batch, but it used to be invisible:
  a half-applied mutation looked exactly like an ordinary 500. The Worker now logs the
  handler and how many statements had committed.

- **A missing Cron trigger on the D1 store is no longer silent.** The DO self-drains via an
  alarm; D1 has none, so a delayed task (a scheduled publish, a retry backoff) runs only
  under a Cron trigger, and forgetting it meant the row simply never went live. The Worker
  warns once per isolate when a request-tail drain leaves a future-due task and no Cron drain
  has been seen, and stops once one fires.

- **`@pramen/cms` collection workflow (`supports`), from a review of #42.** Scheduling now
  converges in any drain order: a publish task draining after its own takedown instant lands
  the row **down** instead of publishing and discarding the takedown, and the takedown task
  spends the pending publish token so a late retry cannot resurrect the row. A reschedule can
  no longer move the publish past a pending takedown. Schedule epochs are range-checked, so
  an epoch-microseconds slip is a 400 rather than a `RangeError` 500, and a year-10000 value
  can no longer mint a timestamp that sorts before every real one.

  Revision history stopped leaking: `collectionListRevisions` projects each snapshot to the
  caller's readable fields (it returned the raw JSON from a flatly-granted table), restore
  writes back only that set, and `cmsPolicies` no longer grants update/delete on the
  append-only revisions table. The generic CRUD handlers gained input validation: an
  operator object where an id belongs returned an arbitrary row, and `collectionList` clamps
  its limit.

  `createCollectionHandlers` now requires your schema and validates the whole registry at
  boot: managed columns are checked for type, nullability and `hidden()` rather than by name
  alone; declared fields must be real columns that can hold their type; `orderBy` must name a
  real column (SQLite resolves an unknown quoted name to a *constant*, so a typo sorted every
  row equal, silently); the entity must be in the default partition; and two collections may
  not share an entity, since the ACL OR-merges their policies and would widen the public
  scope.

  The public read scope treats `publishedAt IS NULL` as published, so rows seeded or imported
  without a stamp no longer vanish the moment `scheduling` is enabled, and it grants
  `publishedAt` so "newest published first" stops 403ing for anonymous.

- **The collection editor can publish.** With `drafts` enabled there was no UI path at all:
  `collectionCreate` seeds `status: "draft"` and `collectionUpdate` strips `status`, so a row
  authored in the editor could never be made public. Adds publish/unpublish, a schedule
  picker, a preview link and a restorable revision list, all driven by `supports`.

### Removed

- **`embed` for `@pramen/cms-astro` and the Worker's `basePath`,** both reverted before
  release. `embed` generated a Worker entrypoint against a `dist/_worker.js` layout only
  `@astrojs/cloudflare` v12 emits; v13/v14 hand the build to `@cloudflare/vite-plugin` and
  emit no such file, so the generated entry could not resolve its first import. `basePath`
  had no other consumer and four defects that only surface once something is mounted:
  `/files` and `/media` were dead under a prefix, minted URLs did not know about it, and
  `basePath: "/"` 404'd everything. Both will return built against the current adapter.

## [Shipped, version unrecorded: between 0.0.15 and 0.0.51]

These entries sat under "Unreleased" while the file went untended. The work SHIPPED; which
release carried it was never recorded, so they are kept verbatim rather than assigned a
version they might not belong to.

### Added

- **Session revocation, without a session store.** Tokens are stateless (roles baked in at
  login), so a token used to outlive any change to the account behind it. Two mechanisms
  close that gap. **`refreshSession()`** (`@pramen/auth`, authenticated, in both
  `authHandlers` and `createMagicLinkAuth`) re-reads `roles`/`active` and reissues a token:
  refreshing at ~half-TTL keeps `AUTH_SESSION_TTL_SECONDS` short (bounding how long a stale
  role lingers) and picks up a role **grant** immediately, e.g. after a subscription
  checkout, with no re-login. It 401s for a deleted or deactivated account, so a refresh
  can't launder a revoked session into a longer-lived one. For hard revocation, a **KV
  denylist**: `setUserActive(false)` / `deleteUser` write `authDenied:<username>`, which the
  Worker checks right after resolving identity (before both the DO and D1 paths) and fails
  **closed** with 401 (never a silent downgrade to anonymous), covering HTTP and the
  WebSocket upgrade. The entry self-expires at the session TTL, so the list never grows;
  reactivation lifts it (the key is username-scoped and would otherwise block a fresh login).
  `denySession` / `allowSession` / `isSessionDenied` are exported from `@pramen/server` for
  app-driven revocation.

### Fixed

- **The admin dashboard rendered blank against any real deployment.** `GET /tenants`
  returns `DoRef[]` (`{tenant, partition}`, one entry per registered Durable Object),
  but `@pramen/admin` typed the call `string[]` and passed each entry straight to
  `<SelectItem>`. React throws on an object child, so the whole dashboard failed to
  render for anyone whose deployment had even one tenant, which is all of them. Present
  since the tenant picker was added and shipped through 0.0.44.

  The client now normalizes: tenant names are extracted, deduped (a tenant spanning
  several partitions is one choice in a picker that selects tenants) and sorted, so KV
  listing order cannot reshuffle the list. A plain `string[]` is still accepted: the
  admin is a client you point at arbitrary deployments, which need not run the version
  that built the bundle.

  The server side is unchanged: its shape carries the partition, and flattening it there
  would have been a lossy breaking change to fix a consumer's parse. The new test pins
  the contract by annotating the fixture with the server's own exported `DoRef` type, so
  a change to that shape now fails `bun run typecheck` instead of silently blanking the
  admin again.

- **`@pramen/auth` was unusable on Cloudflare.** Password hashing used 600k PBKDF2
  iterations (OWASP guidance), but workerd caps PBKDF2 at **100k** and throws rather than
  clamping: `NotSupportedError: Pbkdf2 failed: iteration counts above 100000 are not
  supported`. Every `signup` and `login` returned a 500 on any real deployment. New hashes
  are now written at the platform maximum, which is also the strongest KDF Workers offers
  (WebCrypto there has no scrypt or argon2). Lowering the count is safe because the
  iteration count is encoded in the stored string and read back on verify.

  This escaped the entire test suite because Bun, which runs the tests, and which
  `lopata` runs workers on, has no such cap, so the bug was reachable only by deploying.
  The new regression test therefore asserts the **number recorded in the stored hash**
  rather than any behaviour, since behaviour under Bun cannot tell 100k from 600k.

  Verification also gained a diagnosis: the count comes FROM the stored hash, so a row
  written at 600k by an earlier release (or by a Bun/Node deployment sharing a database
  with a Worker) can never be verified on Workers. That now raises an error naming the
  count, the cap and the remedies, instead of a bare `NotSupportedError`, or, if a caller
  swallowed it, a silent "wrong password" that locks the account out with nothing logged.
- **A live WebSocket could outlive its token.** The token was verified once at upgrade and
  the identity fixed for the life of the socket, so a long-lived or hibernating connection
  kept calling and receiving pushes indefinitely past `exp`: role changes and revocation
  only ever bit on reconnect. The DO now re-checks `exp` on every message: an expired socket
  gets an `unauthorized` error frame and is closed with **4401**, and expired sockets are
  dropped from the broadcast path instead of pushed to. `Identity` carries `exp` (a standard
  claim, so it needed explicit plumbing past the custom-claim passthrough); synthetic
  `callPrivileged` identities carry none and are never treated as expired.

- **`@pramen/client` `call()` no longer silently resolves `undefined`.** A 2xx response
  that isn't the `{ ok: true, result }` envelope (e.g. a trailing-slash base url routed to
  the Worker help page) now throws a `PramenError` with the status instead of resolving
  `undefined`. The base url is also normalized (trailing slash stripped) so `${url}/rpc`
  can't become `//rpc`.
- **`@pramen/client` D1 read-your-writes bookmark keeps the maximum**, not
  last-response-wins: a slower earlier response can no longer clobber a newer bookmark and
  regress read-your-writes under concurrency.
- **`@pramen/client` surfaces live-connection failures.** A missing WebSocket
  implementation, or a socket that keeps closing past `maxReconnectAttempts` (default 8),
  now fires a new optional `onConnectionError` subscribe callback instead of hanging
  forever behind a permanent loading state. Reconnect backoff gained jitter and only resets
  after the connection has stayed open a few seconds (no accept-then-close hot-loop).

### Changed

- **`pramen schema diff` now reports modifier and partition changes**, not just column
  types: `notNull`/`unique`/`primaryKey`/`generated`/`default`/`hidden` changes and
  entity partition moves are surfaced, each labeled `[NOT applied on boot]` because the
  boot migrator only rebuilds on a type change (partition moves need a manual cross-DO data
  migration).
- **Migration docs corrected:** destructive migrations are gated behind
  `PRAMEN_ALLOW_DESTRUCTIVE` (off by default), not auto-applied. Fixed the misleading
  "auto-applied" wording in the CLI, `schema diff`, and the README/docs.

## [0.0.14] - 2026-06-25

### Added

- **`ctx.queue`, native Cloudflare Queues.** A producer + consumer seam (the same shape
  as `ctx.mail`): `ctx.queue.send(binding, body, opts?)` / `sendBatch(...)` over a
  `QueueAdapter` (Cloudflare / in-memory), plus a consumer dispatch: register handlers in
  `app.queues` (keyed by queue name) and wire `createPramen(app).queue` as the Cloudflare
  `queue(batch, env)` entry. Distinct from `ctx.tasks` (the transactional outbox): a queue
  send is **not** transactional with the write, but gets platform-native batching, retry,
  and dead-letter, and a consumer that can run in another Worker. Sending to an undeclared
  queue fails closed.
- **D1 read replicas via the Sessions API.** The D1 store opens one `db.withSession()` per
  request: mutations anchor `first-primary` (reads see current data, writes go to the
  primary), queries `first-unconstrained` (nearest replica). Responses carry an
  `x-pramen-d1-bookmark` header that `@pramen/client` captures and replays for transparent
  **read-your-writes**. `PRAMEN_STORE=d1` makes the D1 path the app-wide default (the
  `x-pramen-store` header still overrides per request).

### Fixed

- **Reserved-word identifiers.** The DDL generator and migrator emitted bare identifiers,
  so a column or table named after a SQL keyword (`order`, `group`, …) broke the migration
  outright, and would have broken every read/write once created. All identifiers are now
  double-quoted through a single `quoteIdent` authority (DDL, the table-rebuild, reads, and
  writes). Backward-compatible: existing stores don't re-migrate.
- **Live queries under `PRAMEN_STORE=d1`.** The D1 default routed `/live` onto the D1 path
  and returned a `400` instead of falling through to the Durable Object, silently
  disabling live subscriptions. Live queries now always use the DO.
- **Unbound Durable Object.** A request routed to the DO with no DO bound crashed the whole
  RPC surface (`Cannot read 'get' of undefined`). It now returns a clear `400`, and
  `partitionStubFor` throws an actionable message pointing at the `x-pramen-store: d1`
  header.

### Documentation

- The `x-pramen-store: d1` **header is the reliable way to pin the D1 store**: a
  `PRAMEN_STORE` env default can be dropped by some adapters' `cloudflare:workers` env
  proxies (e.g. Astro's).
- A trailing-slash-enforcing framework (Astro `trailingSlash: 'always'`) 308-redirects
  `/rpc/*` and browsers drop the POST body on the redirect, so use `'ignore'` / `'never'`
  for the API routes.

## [0.0.13] - 2026-06-23

### Added

- **Per-handler authorization.** `query` / `mutation` accept an `auth` option
  (`"authenticated"` | role list | `(identity) => boolean`), enforced before the handler
  runs, to gate handlers that reach `ctx.kv` / `ctx.env` / `ctx.mail` / `ctx.queue`
  directly (those bypass the row-level ACL).

## [0.0.12] - 2026-06-23

### Added

- **`ctx.mail` facade.** Send email through an adapter seam: Cloudflare Email Sending (the
  `EMAIL` / `send_email` binding, no API keys), with a dev capture mode and an in-memory
  adapter for tests. Available in handlers and task-drain contexts.

### Fixed

- `ctx.mail` **fails closed** when unconfigured, so a misconfigured production never
  silently stashes a security email; the example's dev inbox handlers are admin-gated.

## [0.0.11] - 2026-06-23

### Added

- **Declarative `$triggers`.** An entity may declare
  `triggers: [trigger({ task, on: { create?, update?, delete? } })]`; a matching ORM write
  auto-enqueues the task in the write's transaction: no `ctx.tasks.enqueue` in the handler.

### Fixed

- Closed the trigger security + production gaps from the audit: `hidden()` columns stripped
  from payloads, a loop guard for task-handler writes, value-change semantics on
  field-filtered updates, and fail-fast validation of trigger → task wiring.

## [0.0.10] - 2026-06-23

### Added

- **Deferred tasks: a transactional outbox.** `ctx.tasks.enqueue({ kind, payload, delayMs? })`
  writes to an outbox table **atomically with the mutation**; a drainer runs the matching
  `app.tasks` handler after commit, off the write path. At-least-once with retry/backoff,
  dead-letter, and a `meta.id` idempotency key. The DO self-drains via an alarm; the D1
  store drains via a Cron Trigger (`createPramen().scheduled`).

### Fixed

- Production-hardened the outbox: claim-based concurrent drains (disjoint batches),
  retention pruning, and stale-claim reclaim.

## [0.0.9] - 2026-06-23

### Added

- `createUserHandlers({ table })` + `authPolicies(...)`: user management (admin + self)
  over any `authSchema`-shaped table.

### Fixed

- **Security:** magic-link login keys on the immutable `username`, not the mutable `email`
  to prevent account takeover and a PK-collision migration regression.

## [0.0.8] - 2026-06-23

### Added

- `@pramen/auth` user management (admin + self) plus hardening.

### Fixed

- `update` / `delete` / relation loads resolve the real primary key (not a hardcoded `id`),
  fixing entities whose PK isn't `id` (e.g. `auth_users`, PK = `username`); `hidden()`
  columns are stripped from every read projection.

## [0.0.7] - 2026-06-23

### Added

- Passwordless **magic-link login** (`createMagicLinkAuth`) via Cloudflare Email Sending.

### Fixed

- Publish: rewrite `workspace:*` dependency ranges to concrete versions before
  `npm publish`: the previously published `@pramen/react` / `@pramen/auth` shipped an
  unrewritten `workspace:*` dep and were uninstallable.

## [0.0.6] - 2026-06-23

### Changed

- Release-workflow / CI maintenance (GitHub Action version bumps); no library changes.

## [0.0.5] - 2026-06-22

### Added

- **SQL-expression column defaults**: `defaultTo(t.text(), expr.now())` / `expr.raw(sql)`,
  emitted unquoted and parenthesized in the DDL.

## [0.0.4] - 2026-06-22

### Added

- **Durable Object partitions.** An entity may declare a `partition` (the DO class it lives
  in); partition-aware routing, per-partition migrate + admin endpoints, a self-maintained
  `(tenant, partition)` registry, and static rejection of cross-partition relations.
- **`uuid` field type**: `t.uuid()` with `generated()` + `primaryKey()`, validated on write.

## [0.0.3] - 2026-06-22

### Fixed

- Relation-aware `WhereClause` for relationless entities; annotated release tags in the
  bump script.

## [0.0.2] - 2026-06-22

First published release, the foundational runtime:

- Schema + handlers + ORM over a `Driver` / `Dialect` substrate seam (DO SQLite + D1).
- Deny-by-default **ACL**: roles, policies, row-level scopes, cell-level field permissions,
  and dynamic resolvers.
- **Live queries** over Hibernatable WebSockets with row-level (digest-diff) invalidation.
- Additive **schema migrations** on boot; query operators, OR/AND, cursor pagination,
  count + aggregates.
- **File storage** on R2 (`fileRef` column + `ctx.files` signed URLs).
- `ctx.kv`, `ctx.env`, CORS, public pre-auth routes + an anonymous role.
- Tenant registry + authorization + point-in-time recovery; the admin data API and the
  `@pramen/admin` dashboard; `@pramen/auth` (credential → JWT) and the `@pramen/client` /
  `@pramen/react` clients.

_(The project was briefly named `mrak` during pre-release development.)_

[0.0.14]: https://github.com/netvarec/pramen/compare/v0.0.13...v0.0.14
[0.0.13]: https://github.com/netvarec/pramen/compare/v0.0.12...v0.0.13
[0.0.12]: https://github.com/netvarec/pramen/compare/v0.0.11...v0.0.12
[0.0.11]: https://github.com/netvarec/pramen/compare/v0.0.10...v0.0.11
[0.0.10]: https://github.com/netvarec/pramen/compare/v0.0.9...v0.0.10
[0.0.9]: https://github.com/netvarec/pramen/compare/v0.0.8...v0.0.9
[0.0.8]: https://github.com/netvarec/pramen/compare/v0.0.7...v0.0.8
[0.0.7]: https://github.com/netvarec/pramen/compare/v0.0.6...v0.0.7
[0.0.6]: https://github.com/netvarec/pramen/compare/v0.0.5...v0.0.6
[0.0.5]: https://github.com/netvarec/pramen/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/netvarec/pramen/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/netvarec/pramen/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/netvarec/pramen/releases/tag/v0.0.2
