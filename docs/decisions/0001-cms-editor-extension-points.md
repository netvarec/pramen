# 0001: CMS editor extension points for a themed admin

Status: **accepted** 2026-11-28 (contracts agreed in review; implementation follows in its own PRs)

## Context

A site restyled its CMS admin by rewriting `@pramen/cms-editor`'s source at build time:
about 130 text replacements across the editor, plus its own copies of slot components. Every
editor release breaks the rewrites. Most of them are general fixes that go into the editor
directly and change no contract (listed at the end). This document covers the rest: places
where a theme needs to put its own UI in and has no seam today.

A slot is a promise kept for years, so the bar stays the one `build-editor.ts` states:
evidence that the seam is wanted, and a contract narrow enough to keep.

## Rules every contract below follows

- **A slot is a key in `EDITOR_SLOTS`**, its contract a type in `slots.ts`, and the editor's
  default module is declared against that type. No optional exports: the build cannot check
  which export a module has, and the default would not be type-checked against the contract.
- **"No slot" is a default that exports `null`.** `mediaOverview`, `mediaUpload`,
  `typeOverview` and `createMenu` default to a module exporting `null` (typed
  `ComponentType<P> | null`; for `mediaOverview` the export is `{ label(): string; Component:
  ComponentType<MediaOverviewProps> } | null`, see X2), like `mediaSources` defaults to `[]`.
  The editor then behaves as today.
- **Labels are functions** (`label(): string`), evaluated at render, so they follow the
  editor's language. A string at module level is evaluated before the locale is set.
- **What a caller may not do is absent, not flagged.** An action the editor would not offer
  (no `canEdit`, no `cms.mediaDownload`, no `cms.mediaTerms`) is missing from the props, so a
  theme cannot render a button that always fails. Booleans beside always-present functions
  invite exactly that.
- **Errors.** An action rejects with a `SlotError` (`{ message: string; code?: string;
  status?: number }`, the shape of the API client's error, declared in `slots.ts` because
  `api.ts` is not a leaf), so a theme can tell 403, 409 and a network failure apart. When an
  action rejects, the editor does NOT also show the error in its banner: the slot shows it.
  Destructive actions do not ask: the slot confirms, the editor never adds a second prompt.
- **One record type.** Slots receive the editor's own `Media` (`types.ts`, a leaf, exported
  from `slots.ts`), corrected to match the server: `file.uploadedAt?: number` (epoch ms),
  `file.filename?: string | null`, `alt?: string | null`.

## Decisions

### X1 `mediaFile`: the whole file detail

Today `mediaDetail` (`MediaDetailFrame`) gets finished pieces (`preview`, `details`,
`actions`): a theme can rearrange them, not build its own form.

New slot key **`mediaFile`**, export `MediaFile`. Its default module is today's
`MediaDetail` moved out of `components.tsx`, declared against `MediaFileProps`, and it keeps
composing `MediaDetailFrame` from the `mediaDetail` slot. So a theme that only rearranges
keeps the frame slot, and one that needs its own form replaces `mediaFile`. Setting BOTH is a
build error (the frame would be dead code). The frame slot stays; nothing is deprecated.
`@pramen/cms-theme-gs` keeps its frame.

```ts
export interface MediaFileProps {
  media: Media;
  /** Resolved URL of the bytes. */
  url: string;
  /** Media vocabularies and their terms. Present only with `cms.mediaTerms`. */
  tags?: { taxa: { id: string; slug: string; label: string }[]; terms: Record<string, { id: string; label: string }[]>; load(): Promise<string[]>; set?(termIds: string[]): Promise<void> };
  /** Present only for a caller who may author (`cms.canEdit`). */
  saveAlt?(alt: string | null): Promise<Media>;
  /** Moves the file to the TRASH (restorable), not `purgeMedia`. Does not ask. On success the
   * editor closes the detail, so the component unmounts during its own `await`. */
  trash?(): Promise<void>;
  /** Present only when the server signs downloads (`cms.mediaDownload`). */
  download?(): Promise<void>;
  close(): void;
}
```

### X2 `mediaOverview`: content before a kind is chosen, kinds as tabs

The site shows a library overview (counts and recent files per kind) as the first tab, with
the kinds as tabs instead of chips.

- Runtime config `mediaKinds: "chips" | "tabs"` (shell, like `hideControls`), default
  `"chips"`. `"tabs"` renders podoba `SectionTabs` in the same place.
- **View state is in the URL** (`?view=overview|all|<kind>`), so a reload and the way back
  from a file keep it. Overview and "All" are separate views.
- `hideControls: ["mediaFilters"]` hides the kind control in both shapes, and with it the
  overview entry: the screen is the plain grid, as today.
- New slot **`mediaOverview`**, ONE export `mediaOverview: { label(): string; Component:
  ComponentType<MediaOverviewProps> } | null` (default `null`), so a theme cannot ship the
  component without its label and the default module has the export too. When present it is
  the first entry of the kind control and the default view.
- **Counts come from the server**, never from paging `listMedia` (capped at 200): new
  handlers `countMedia({ kind? })` and `countPages({ contentType?, status? })`, viewer-gated,
  declared as `cms.counts`. They aggregate through `ctx.db` (the caller's read scope) and
  exclude the trash, so a number always matches the list it labels. Without `cms.counts` the
  overview gets no `count`.

```ts
export interface MediaOverviewProps {
  /** Newest files of one kind (or all): a short strip, not a page. */
  recent(kind: MediaKind | null, limit: number): Promise<Media[]>;
  count?(kind: MediaKind | null): Promise<number>;
  url(media: Media): string;
  /** Switch to one kind's grid; `null` is the "All" view, not the overview. */
  onKind(kind: MediaKind | null): void;
  onOpen(mediaId: string): void;
  /** Bumped after an upload, an import, a trash or a restore. */
  revision: number;
}
```

### X3 `mediaUpload`: confirm and queue

New slot **`mediaUpload`**, export `MediaUpload` (default `null`: the editor uploads at once,
as today). It is used wherever the editor uploads: the Media screen and the media field's
picker. The slot OWNS its surface (dialog, sheet, inline), like a source with `frame: "own"`;
the editor mounts it while open and unmounts it on `onClose`. It is never opened for a caller
without `canEdit`.

```ts
export interface MediaUploadProps {
  /** May be empty (opened from the create menu): the slot lets the user pick files. */
  files: File[];
  /** Upload one file. Idempotent per `File` object: a retry after the bytes landed reuses the
   * signed ref and only registers it again; a retry after registration returns the same row.
   * A rejection does NOT mean nothing was stored. */
  upload(file: File, opts?: { signal?: AbortSignal; onProgress?(sent: number, total: number): void }): Promise<Media>;
  /** Close. The editor reloads the library whether or not every file succeeded. */
  onClose(): void;
}
```

Server change for the idempotency: `createMedia` with a key that already has a row returns
that row (`{ ...row, existing: true }`), still only under the tenant's media prefix, and only
when the row is readable through `ctx.db` (the caller's read scope) and not in the trash. The
key is not a secret (it is in every public `/media/` URL), and today's duplicate check is a raw
query that bypasses the read ACL and sees trashed rows, so returning what it finds would hand
a caller a row `find` would not, or report success for a file that is not in the library. In
every other case it stays a refusal, now a 409 (was 400) so the upload queue can tell it apart.
No "category" input: the server has nowhere to store one, and the site drops the step.

### X4 `MediaSource.frame`

```ts
interface MediaSource { /* … */ frame?: "editor" | "own" }
```

Applies in `"library"` mode only (in the field picker a source is always a tab). `"editor"`
(default) keeps the editor's `Dialog` around it; `"own"` renders `Browser` alone, and the
source then owns closing too (Esc included) and must call `onCancel`.

### X5 Sections under a content type's list

The site puts tabs under Pages: an overview, the status tabs, and Navigation (an admin page).

- **Status tabs** are built in, on `cms.pagesByStatus`.
- **An admin page as a section** is declared where admin pages are, on the server:
  `adminPage(slug, { …, section: { contentType: "page" } })`, and the same on `adminPanel()`.
  The tab uses the page's own `label`. `validateAdminPages` checks that `section` names exactly
  one parent key, so a later `section: { collection }` is an addition.
- **It leaves the main nav only while its parent renders.** The parent screen
  `/types/:slug` exists only on a deployment split by type and not under `hidePages`, and a
  type can be deleted; in every other case the page stays in the nav as today.
- **One canonical URL**: `/types/:slug?section=<adminPage slug>`. `/apps/:slug` of a page
  shown as a section redirects there, so bookmarks, `extraNav` and the lit nav entry agree.
- **Order**: overview (if any), status tabs, then sections by their `navOrder`.
- **Overview**: slot **`typeOverview`**, export `TypeOverview` (default `null`).

```ts
export interface TypeOverviewProps {
  contentType: ContentType;
  count?(status: PageStatus | null): Promise<number>; // with cms.counts
  onStatus(status: PageStatus | null): void;
  href: (page: EditorPage, params?: Record<string, string>) => string;
  navigate: (page: EditorPage, params?: Record<string, string>) => void;
  revision: number;
}
```

As implemented (#120): `onStatus` takes the editor's status TABS (`PageStatusFilter`:
`"published" | "drafts" | "archived"`), which is what the list filters by, and the props carry
`statuses` (empty without `cms.pagesByStatus`) and `href` with `HrefOptions`. `count` waits for
`countPages` and `cms.counts` (X2) and `revision` for an overview that writes; both are
optional additions, so adding them later does not break a theme.

### X6 The nav lights the open page's type

The page screen publishes its content type the way screens publish the breadcrumb, and on a
deployment split by type the layout lights `type:<slug>` while a page is open. This changes
what `NavContext.active` holds on `/pages/:id` (was `""`), which `transformNav` reads: it goes
into the `NavHooks` docs and the changelog.

### X7 Create intents and `createMenu`

**Intents** are a general editor API. `href(page, params, { intent: "create" })` adds
`?intent=create`.

- Built-in screens act on it and then CLEAR it with a router `replace` that keeps the other
  params, so a reload or Back does not reopen the dialog: a type's list opens New page, Users
  opens Invite, a collection goes to `new`, Media opens the upload (X3, empty `files`) for
  `intent=upload` and a source for `intent=source:<id>`.
- An admin page or panel declares what it accepts: `adminPage(slug, { …, intents: { create:
  { label, roles? } } })`, same on `adminPanel()`. `listAdminPages` returns the intents already
  filtered for the caller: opening a page is not the right to create in it. An undeclared
  intent is dropped, never delivered.
- Delivery is `{ name: string; seq: number }`, so the same intent twice (the create menu used
  on a screen that already had it) is two deliveries. The admin-page route removes the intent
  from the URL AT delivery (the same router `replace`) and keeps `{ name, seq }` in its own
  state, so a panel that never calls `clearIntent` cannot have it redelivered by a reload;
  `clearIntent` only drops the in-memory delivery. Block Kit: `page_load` carries
  `intent?: string` (the name only; one `page_load` is one delivery, and no later interaction
  carries it), mirrored in the editor's `AdminPageInteraction`. Panels: the panel runtime
  passes `intent?` and `clearIntent?`, both optional, and a panel must work without them,
  because adding props does not bump `PANEL_RUNTIME_CONTRACT`.
- No `history.replaceState`, no `window` events: those are invisible to the router, the
  unsaved-changes guard and a panel that mounts after the event fired.

**`createMenu`**: slot, export `CreateMenu` (default `null`: no menu). The editor computes
the destinations, so a theme does not re-derive roles and capabilities, and renders it ONCE at
layout level as a modal or sheet (there is no anchor; a popover at a button is not part of the
contract).

```ts
export interface CreateDestination {
  /** Stable, e.g. "type:page", "collection:lectures", "app:events:create", "invite",
   * "upload", "source:dam". */
  id: string;
  /** The group it belongs to. More kinds may appear in later releases; render an unknown one
   * by its `label`. */
  kind: "page" | "collection" | "adminPage" | "invite" | "upload" | "source" | (string & {});
  /** Already translated ("New article"). */
  label(): string;
  href: string;
  /** Navigate through the unsaved-changes guard; returns whether it went (false when the
   * reader chose to stay), like `AccountMenuRow.onSelect`. */
  go(): boolean;
}
export interface CreateMenuProps {
  destinations: CreateDestination[];
  isOpen: boolean;
  onOpenChange(open: boolean): void;
}
```

`PageHeaderProps` and `HomeScreenProps` gain `openCreateMenu?: () => void`, absent when
`createMenu` is `null`.

## Not slots

General editor improvements that change no contract, made directly in the editor: the "new
page" and "invite" dialogs on podoba's dialog surface (Enter submits, the error stays in the
dialog, no double submit); per-type copy in the create dialog; podoba date, checkbox and select
controls in forms; real `<a href>` nav entries; scroll to top on a new screen; a topbar without
the detail crumb (`topbar: { crumb: false }`); the page list's title link, status badge and row
menu (open, settings, duplicate, archive); page settings as a dialog reachable from the list;
the upload button's pending state; reloading a filtered library after an edit. Texts a theme
adds live in the theme's own catalog.

## Rejected

- **An optional `MediaDetail` export in the `mediaDetail` slot**: the default could not be
  type-checked against it, a misspelt export would silently fall back to the frame, and
  importing a missing named export is a build error in Bun's bundler.
- **Slotting whole screens** (the media screen, the page list): the screens hold the paging,
  filtering and guards every deployment needs, and a theme copying them is the drift this
  replaces.
- **Counting by paging `listMedia`/`listPages`**: capped lists, and a theme calling internal
  handlers through `api.call` is the drift this replaces.
- **`window` events for intents**: see X7.
- **Section membership in runtime config by slug**: a renamed admin page silently drops out.
