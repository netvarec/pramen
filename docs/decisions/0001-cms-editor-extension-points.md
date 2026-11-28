# 0001: CMS editor extension points for a themed admin

Status: **proposed** (contracts only, no code yet)

## Context

A site restyled its CMS admin by rewriting `@pramen/cms-editor`'s source at build time:
about 130 text replacements across the editor, plus its own copies of slot components. Every
editor release breaks the rewrites. Most of them are general fixes, which go into the editor
directly (no contract needed). This document covers the rest: the places where a theme needs
to put its own UI in and has no seam today, so the rewrite is the only way in.

A slot is a promise kept for years, so the bar stays the one `build-editor.ts` states:
evidence that the seam is wanted, and a contract narrow enough to keep. Every contract below
is a TYPE in `slots.ts`, a leaf, and gets everything it needs from the running app as props.

## Decisions

### X1 `mediaDetail` v2: the whole file detail

Today the slot (`MediaDetailFrame`) gets finished pieces (`preview`, `details`, `actions`), so
a theme can rearrange them but not build its own form. The site replaced the whole component.

New optional export **`MediaDetail`** from the same slot module. When the module exports it,
the editor renders it instead of composing `MediaDetailFrame`; the frame contract stays one
more minor version, then goes.

```ts
export interface MediaRecord {
  id: string;
  file: { key: string; filename?: string; contentType?: string; size?: number; uploadedAt?: string };
  alt: string | null;
  createdAt?: string;
}
export interface MediaDetailProps {
  media: MediaRecord;
  /** Resolved URL of the bytes (`/media/<key>` through the API base). */
  url: string;
  /** Vocabularies that apply to media, and their terms by vocabulary slug. Empty when the
   * server has no media terms (`cms.mediaTerms`). */
  taxa: { id: string; slug: string; label: string }[];
  terms: Record<string, { id: string; label: string }[]>;
  canEdit: boolean;
  canDownload: boolean;
  /** Each action calls the server and THROWS with the server's message on a refusal, so the
   * theme shows it where it wants. The editor keeps its list in step on success. */
  saveAlt(alt: string | null): Promise<MediaRecord>;
  loadTerms(): Promise<string[]>;
  setTerms(termIds: string[]): Promise<void>;
  download(): Promise<void>;
  remove(): Promise<void>;
  close(): void;
}
```

### X2 `mediaOverview`: content before a kind is chosen, and how kinds are picked

The site shows a library overview (counts and recent files per kind) as the first tab, with
the kinds as tabs instead of chips.

- Runtime config `mediaKinds: "chips" | "tabs"` (shell, like `hideControls`), default
  `"chips"`. `"tabs"` renders podoba `SectionTabs` in the same place.
- New optional slot **`mediaOverview`**, export `MediaOverview`. When present, the kind control
  gets a first entry (its label from the slot's `overviewLabel` export) that is the default
  view; choosing a kind or searching shows the grid as today.

```ts
export interface MediaOverviewProps {
  api: EditorApi;
  /** Files of one kind (or all), newest first, as the grid's tiles. Paged by the editor. */
  load(kind: MediaKind | null, limit: number): Promise<MediaTile[]>;
  /** Switch the screen to one kind's grid. */
  onKind(kind: MediaKind | null): void;
  /** Open one file's detail (X1). */
  onOpen(mediaId: string): void;
  /** Bumped after an upload, an import or a delete, so the overview reloads. */
  revision: number;
}
```

### X3 `mediaUpload`: confirm and queue

Today Upload sends the chosen files straight away. The site confirms first and shows a queue
with retry. New optional slot **`mediaUpload`**, export `MediaUpload`; absent, the editor
uploads as today.

```ts
export interface MediaUploadProps {
  files: File[];
  /** Sign, PUT, create: the editor's own sequence. Throws with the server's message
   * (`errMsg`), never swallows it. Safe to call again for a file that failed. */
  upload(file: File): Promise<MediaRecord>;
  /** Close the dialog. The editor reloads the library if anything was uploaded. */
  onClose(): void;
  canEdit: boolean;
}
```

No "category" input: the server has nowhere to store one, and the site drops the step.

### X4 `MediaSource.frame`

```ts
interface MediaSource { /* … */ frame?: "editor" | "own" }
```

`"editor"` (default) keeps the editor's `Dialog` around the source on the Media screen;
`"own"` renders the source's `Browser` alone, for a source that brings its own surface.

### X5 Sections under a content type's list

The site puts tabs under Pages: Overview, the status tabs, and Navigation (an admin page).

- **Status tabs** are built in (editor work, not a slot), on `cms.pagesByStatus`.
- **An admin page as a section of a type** is DECLARED where admin pages are declared, on
  the server: `adminPage(slug, { …, section: { contentType: "page", label } })`.
  `listAdminPages` returns `section`; the editor renders that page as a tab of the type's
  screen (`/types/:slug?section=<adminPage slug>`), inside the type's nav entry, and leaves it
  out of the main nav. Declared in app code, so no runtime config names a slug.
- **Overview** is an optional slot **`typeOverview`**, export `TypeOverview`, first tab when
  present: `{ api: EditorApi; contentType: ContentType; onStatus(status: PageStatus | null): void; href; navigate }`.

### X6 The nav lights the open page's type

No contract. The page screen publishes its content type the way screens already publish the
breadcrumb, and the layout lights `type:<slug>` on a deployment split by type.

### X7 `createMenu` and create intents

**Intents** (general editor API, also fixes intents not reaching panels): `href(page, params,
{ intent: "create" })` adds `?intent=create`. The editor acts on it itself: a type's list opens
New page, Users opens Invite, a collection goes to its `new` route. A panel or Block Kit page
receives it from the panel runtime as `intent: string | null` plus `clearIntent()`, re-delivered
on a same-screen navigation through the router (no `history.replaceState`, no window event).
An admin page declares what it accepts: `adminPage(slug, { …, intents: { create: { label } } })`.

**`createMenu`** slot, export `CreateMenu`; absent, no menu. The editor computes the
destinations so a theme does not re-derive roles and capabilities:

```ts
export type CreateDestination =
  | { kind: "page"; contentType: ContentType; href: string; go(): void }
  | { kind: "collection"; collection: CollectionMeta; href: string; go(): void }
  | { kind: "adminPage"; page: AdminPageMeta; label: string; href: string; go(): void }
  | { kind: "invite"; href: string; go(): void }
  | { kind: "upload"; go(): void }
  | { kind: "source"; source: MediaSource; go(): void };
export interface CreateMenuProps {
  destinations: CreateDestination[];
  isOpen: boolean;
  onOpenChange(open: boolean): void;
}
```

`PageHeaderProps` and `HomeScreenProps` gain `openCreateMenu?: () => void` (absent when no
`createMenu` slot is installed), so a header or home screen can open it.

## Not slots

E1–E12 (dialogs on Podoba surfaces, real `<a href>` nav, scroll to top, status tabs, row
menu with Duplicate/Archive, page settings as a dialog, upload pending state) are general
editor improvements and change no contract. Texts a theme adds live in the theme's own catalog.

## Rejected

- **Slotting whole screens** (the media screen, the page list): the screens hold the paging,
  filtering and guards that every deployment needs, and a theme copying them is the drift this
  replaces.
- **`window` events for intents** (what the site does today): invisible to the router, the unsaved
  changes guard and a panel that mounts after the event fired.
- **Section membership in runtime config by slug**: a renamed admin page silently drops out.
