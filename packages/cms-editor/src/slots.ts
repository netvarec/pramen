// The contracts a THEME implements: `@pramen/cms-editor/slots`.
//
// `buildEditor({ slots })` swaps one of the editor's own modules for a host's, and a slot is
// only as good as the promise that its props stay stable. That promise used to live in a
// comment above the component (the screen header's "takes `{ lead, em, children }`"), which a
// theme could read but not import. So a host typed its replacement by copying the props, and
// the copy drifted the first time either side changed. Here it is a type the host imports, and
// the editor's own default for each slot is declared against the SAME type, so a change to a
// contract is a compile error on both sides of it.
//
// A LEAF, and it has to stay one. A theme package typechecks this file with ITS compiler
// options and ITS installed dependencies, so everything reachable from here is part of the
// public surface: it imports only types, only from other leaves (`types.ts` has no imports;
// `nav.ts` has none beyond it and this file), and nothing that needs the editor's generated
// route table, its app context or its router. Everything a slot needs from the running app
// (the API client, the mount prefix, the session's content types, a way to navigate) arrives
// as PROPS for the same reason: a hook export would have to reach into `app-context.tsx`, and
// a theme resolving that module out of its own `node_modules` is a second React context the
// editor never provided, which throws on first render.
//
// The one runtime value is `EDITOR_PAGES`, because a route named in RUNTIME config (an
// account-menu item from the shell) has to be checked against something that exists at runtime.

import type { ComponentType, ReactNode } from "react";
import type { AdminPageMeta, CmsCapabilities, CollectionMeta, ContentType, JsonValue, Media, MediaKind, RpcInput } from "./types";
import type { NavGlyph, NavSection } from "./nav";

export type { AdminPageMeta, CmsCapabilities, CollectionMeta, ContentType, Media, MediaKind } from "./types";

/**
 * What an action handed to a slot rejects with (docs/decisions/0001): the server's message,
 * its machine code when it sent one, and the HTTP status, so a theme can tell a refusal (403),
 * a conflict (409) and a network failure (no status) apart. When an action rejects, the
 * editor does NOT also show it in its banner: the slot shows it, where it belongs.
 */
export interface SlotError {
  message: string;
  code?: string;
  status?: number;
}
export type { ExtraNavLink, NavEntry, NavGlyph, NavIcon, NavSection, NavSectionId } from "./nav";

// --- routes --------------------------------------------------------------------------------

/**
 * Every screen the editor routes to, by the id its router knows it by.
 *
 * Written out rather than derived from the generated route table (`buzola.gen.ts`), because
 * deriving it would put the router and every route module in the type graph of anyone who
 * imports this file. Kept honest from the other side: `routes/_layout.tsx` fails to compile if
 * this list and the router's page map disagree in either direction, and a test compares it with
 * the runtime registry.
 */
export const EDITOR_PAGES = [
  "admin-page",
  "block-type",
  "collection",
  "collection-item",
  "content-type",
  "home",
  "media",
  "menu",
  "menus",
  "page",
  "redirects",
  "schema",
  "settings",
  "taxonomies",
  "taxonomy",
  "type",
  "users",
  "widget-area",
  "widgets",
] as const;

/** A screen of the editor. See {@link EDITOR_PAGES}. */
export type EditorPage = (typeof EDITOR_PAGES)[number];

/** The slice of the API client a slot may use: an authenticated handler call, as the signed-in
 * user, and the resolution of a backend-relative path (a media file, a signed download) to a
 * URL the browser can load. The same two a custom panel is given. */
export interface EditorApi {
  call<T = unknown>(name: string, input?: RpcInput): Promise<T>;
  resolve(path: string): string;
}

/** Options of an `href` a slot builds. */
export interface HrefOptions {
  /**
   * What the screen should do on arrival (docs/decisions/0001, X7). The built-in screens act
   * on `"create"`: a content type's list (or the pooled page list) opens New page, a
   * collection opens a new row, Users opens Invite, each only for a caller allowed to. The
   * screen clears it from the URL as it acts, so a reload does not repeat it. A screen drops
   * an intent it does not accept. On any other screen (the home dashboard, Media) the parameter
   * is inert and stays in the URL.
   */
  intent?: string;
}

// --- pageHeader ----------------------------------------------------------------------------

/** `slots.pageHeader`: the sticky panel with a list screen's `<h1>` and its primary action.
 * Export `PageHeader`. */
export interface PageHeaderProps {
  /** The screen's name ("Media", a collection's plural label). Stable while the screen is
   * open, which is why the default cover art is seeded on it. */
  lead: string;
  /** The screen's state ("3 files", "None yet", "Loading…"). Changes as data arrives. */
  em: string;
  /** The primary action(s): the editor's own `Button`s, with their handlers, refs and disabled
   * state. Media also passes the hidden `<input type="file">` its upload button drives, so
   * render every child, not just the buttons. */
  children?: ReactNode;
  /** Open the create menu (`slots.createMenu`). Absent when the deployment has none, so a
   * header renders its trigger only when there is something to open. */
  openCreateMenu?: () => void;
}

// --- home ----------------------------------------------------------------------------------

/**
 * Where the built-in landing sends `/`, decided by the editor so a home screen of your own
 * does not have to re-derive it.
 *
 * - `pending`: the content types have not been answered yet; nothing is decided.
 * - `collection`: a collections-only deployment (`hidePages`): the first collection.
 * - `type`: a deployment split by content type: the first type's own list.
 * - `pages`: the pooled page list IS the home screen (one content type, or an older server).
 * - `none`: collections-only with no collection to land on.
 */
export type HomeLanding =
  | { kind: "pending" }
  | { kind: "collection"; slug: string }
  | { kind: "type"; slug: string }
  | { kind: "pages" }
  | { kind: "none" };

/** `slots.home`: what `/` renders. Export `HomeScreen`. The default follows `landing`: it
 * redirects for `collection` and `type`, and renders `pageList` for `pages`. */
export interface HomeScreenProps {
  api: EditorApi;
  /** The prefix the editor is mounted under ("/__admin"), for links you build yourself. `""`
   * at the origin root. Prefer `href`, which already includes it. */
  basePath: string;
  /** `null` until the server has answered. */
  contentTypes: ContentType[] | null;
  collections: CollectionMeta[];
  /** Block Kit pages and panels this caller may open, already role-filtered by the server. */
  adminPages: AdminPageMeta[];
  isAdmin: boolean;
  cms: CmsCapabilities;
  landing: HomeLanding;
  /** Go where `landing` points, replacing `/` in history. A no-op for `pending`, `pages` and
   * `none`. */
  goToLanding: () => void;
  /**
   * The pooled page list, when `landing` is `pages`; otherwise `null`.
   *
   * Handed over rather than left out because on such a deployment the nav's "Pages" entry
   * points at `/`, so a home screen that drops this makes the page list unreachable. Render it
   * under your own content, or behind a link of your own.
   */
  pageList: ReactNode;
  /** An href for a screen of the editor, mount prefix included. Put it on a real `<a>` so
   * middle-click and "open in new tab" work. The editor's router intercepts a plain click on
   * a same-document link inside its prefix, so an ordinary anchor stays in-app. */
  href: (page: EditorPage, params?: Record<string, string>, opts?: HrefOptions) => string;
  /** Navigate in-app. */
  navigate: (page: EditorPage, params?: Record<string, string>) => void;
  /** Show a message in the chrome's error banner; `""` clears it. */
  onError: (message: string) => void;
  /** Open the create menu (`slots.createMenu`). Absent when the deployment has none. */
  openCreateMenu?: () => void;
}

// --- createMenu ----------------------------------------------------------------------------

/** One place the create menu can send the reader: a screen, opened with a create intent. */
export interface CreateDestination {
  /** Stable: `"type:<slug>"`, `"pages"` (the pooled page list), `"collection:<slug>"`,
   * `"app:<slug>:<intent>"`, `"invite"`. */
  id: string;
  /** The group it belongs to. More kinds may appear in later releases; render an unknown one
   * by its `label`. */
  kind: "page" | "collection" | "adminPage" | "invite" | "upload" | "source" | (string & {});
  /** Already translated ("New article"), evaluated at render so it follows the language. */
  label(): string;
  /** Mount prefix and intent included, for a real `<a>`. */
  href: string;
  /** Navigate through the unsaved-changes guard; returns whether it went (false when the
   * reader chose to stay), like `AccountMenuRow.onSelect`. Closes the menu when it went. */
  go(): boolean;
}

/**
 * `slots.createMenu`: a menu of everything this caller can create, across content types,
 * collections, admin screens and users. Export `CreateMenu`; the editor's default exports
 * `null`, and then there is no menu and no `openCreateMenu` anywhere.
 *
 * The editor computes `destinations` (roles and capabilities already applied: what the caller
 * may not create is absent) and renders the menu ONCE at layout level, so it is a modal or a
 * sheet; there is no anchor to pop over. A `go()` that went also closes the menu.
 */
export interface CreateMenuProps {
  destinations: CreateDestination[];
  isOpen: boolean;
  onOpenChange(open: boolean): void;
}

// --- detailHeader --------------------------------------------------------------------------

/**
 * `slots.detailHeader`: the header of ONE record's screen: a way back to the list it belongs
 * to, and its title. Export `DetailHeader`.
 *
 * Every detail screen renders it: the page editor, a collection item, a block type, a content
 * type, a menu, a vocabulary, a widget area.
 */
export interface DetailHeaderProps {
  /** The record's name, or "New …" while it is being created. */
  title: ReactNode;
  /** The label of the list this record belongs to ("Types", "Menus", a content type's name). */
  parent: string;
  /** That list's href, mount prefix included, for a theme that renders the way back as a
   * real link. The default renders a button and does not use it. */
  href: string;
  /** Go back to the list. Already wrapped in the screen's unsaved-changes guard where it has
   * one, so call it rather than following `href` yourself on a plain click. */
  onBack: () => void;
  /** Facts about the record that sit beside the title: its slug, a "defined in code" badge. */
  children?: ReactNode;
}

// --- media ---------------------------------------------------------------------------------

/**
 * `slots.mediaDetail`: the dialog frame around one file's detail. Export `MediaDetailFrame`.
 *
 * The editor owns what is IN it (the preview element, the alt-text form, the facts, the tags,
 * the actions and their handlers); the frame decides where each part goes and owns the
 * dialog: overlay, dismissal, focus, the close control.
 */
export interface MediaDetailFrameProps {
  /** The dialog's title: the filename, dressed. */
  title: ReactNode;
  /** The file itself: an `<img>` for an image, a placeholder with the extension otherwise. */
  preview: ReactNode;
  /** The alt-text field, the file's facts (type, size, upload date, URL) and its tags. */
  details: ReactNode;
  /** Save, preview, download, copy URL, delete, close, as one row. */
  actions: ReactNode;
  /** Dismiss. Called for Esc, an outside click and the close control alike. */
  onClose: () => void;
  /** The accessible name for the close control. */
  closeLabel: string;
}

/**
 * `slots.mediaFile`: ONE file's whole detail, its form included. Export `MediaFile`.
 * (docs/decisions/0001, X1)
 *
 * The default is the editor's own detail, which composes `MediaDetailFrame` from the
 * `mediaDetail` slot: a theme that only rearranges the parts replaces that frame and keeps
 * this; a theme that needs its own form replaces this. Setting both is a build error.
 *
 * What the caller may not do is ABSENT rather than flagged: no `saveAlt`/`trash` without
 * `canEdit`, no `download` without `cms.mediaDownload`, no `tags` without `cms.mediaTerms` (and
 * no `tags.set` without `canEdit`). Every action rejects with a {@link SlotError}.
 *
 * Only `tags.load` is stable across renders; the other actions are new functions on each one.
 * Call them from handlers, not from effects that list them as dependencies.
 */
export interface MediaFileProps {
  media: Media;
  /** The file's public URL (`/media/<key>` through the API base). */
  url: string;
  tags?: {
    /** Media vocabularies, and their terms by vocabulary slug. */
    taxa: { id: string; slug: string; label: string }[];
    terms: Record<string, { id: string; label: string }[]>;
    /** The term ids this file has now. STABLE for the open file, so it is safe in effect deps. */
    load(): Promise<string[]>;
    /** Replace the file's terms with exactly these. Never call it after `load` rejected: the
     * current terms are unknown then, and a set would silently drop every term not ticked. */
    set?(termIds: string[]): Promise<void>;
  };
  /** Save the alt text (`null` clears it). Resolves with the saved row. */
  saveAlt?(alt: string | null): Promise<Media>;
  /** Move the file to the TRASH (restorable from the Media screen), not a purge. Does not ask:
   * the slot confirms. On success the editor closes the detail, so the component unmounts
   * during its own `await`. */
  trash?(): Promise<void>;
  /** Download the file under the name it was uploaded with. */
  download?(): Promise<void>;
  /** Close the detail. */
  close(): void;
}

/** One file, as the library grid shows it. */
export interface MediaTile {
  id: string;
  /** The uploaded filename, or the id for a file stored without one. */
  filename: string;
  /** Bytes, when the store recorded them. */
  size: number | undefined;
  /** `size`, formatted ("84 KB"). */
  sizeLabel: string;
  /** The extension in capitals ("PDF"), for a non-image placeholder. */
  ext: string;
  /** The stored MIME type, when there is one. */
  contentType: string | undefined;
  /** The full-size URL of an image; `null` for anything the browser should not try to render
   * as one. Load it lazily: a page of the library is sixty of these. */
  src: string | null;
  alt: string;
  /** Whether this file's detail is open. */
  selected: boolean;
  /** Open this file's detail. */
  onOpen: () => void;
}

/** `slots.mediaGrid`: the media library's grid. Export `MediaGrid` AND `MediaLibraryEmpty`. */
export interface MediaGridProps {
  /** The grid's accessible name. */
  label: string;
  /** Never empty: an empty library renders `MediaLibraryEmpty`, and a filter that matched
   * nothing is the editor's own message, since clearing the filter is the way out. */
  tiles: MediaTile[];
}

/** The library with nothing in it at all (no filter applied). */
export interface MediaLibraryEmptyProps {
  title: string;
  description: string;
}

// --- mediaOverview -------------------------------------------------------------------------

/**
 * What the library overview is handed (`slots.mediaOverview`, docs/decisions/0001, X2): the
 * content of the Media screen before a kind is chosen, e.g. counts and the newest files per
 * kind. Every read goes through the caller's session, so it shows what the grid would.
 */
export interface MediaOverviewProps {
  /** Newest files of one kind (`null`: of every kind): a short strip, not a page. */
  recent(kind: MediaKind | null, limit: number): Promise<Media[]>;
  /** How many files of one kind there are, uncapped. ABSENT on a server without counts, so
   * an overview never shows a number taken from a capped list. It can appear after the first
   * render (the server's capabilities arrive after a direct load of Media); the editor then
   * remounts the overview rather than hand it a changed prop. */
  count?(kind: MediaKind | null): Promise<number>;
  /** Where a file's bytes load from, for an `<img>` or a link. */
  url(media: Media): string;
  /** Switch to one kind's grid; `null` is the "All" view, not the overview. */
  onKind(kind: MediaKind | null): void;
  /** Open one file's detail, as a tile in the grid does. */
  onOpen(mediaId: string): void;
  /** Bumped after an upload, an import, a trash, a restore or a saved alt text: refetch when it
   * changes. The other props stay the same functions between bumps. */
  revision: number;
}

/** `slots.mediaOverview`: export `mediaOverview` as this, or `null` (the default: no overview,
 * the screen opens on the grid). One export carrying both halves, so a theme cannot ship the
 * component without the label its tab or chip is drawn with. When present it is the FIRST
 * entry of the kind control and the default view (`?view=overview`). */
export interface MediaOverviewSlot {
  /** The entry's label ("Overview"), evaluated at render so it follows the language. */
  label(): string;
  Component: ComponentType<MediaOverviewProps>;
}

// --- typeOverview --------------------------------------------------------------------------

/**
 * `slots.typeOverview`: the first tab under a content type's page list, before the status
 * tabs and the sections (docs/decisions/0001, X5). Export `TypeOverview`, a component or
 * `null` (the default: no overview, the list opens as before). When present it is the
 * default view of `/types/:slug`, and "All" moves to `?status=all`.
 */
export interface TypeOverviewProps {
  contentType: ContentType;
  /** The status tabs this server can filter by, in the editor's order. EMPTY on a server
   * without `pagesByStatus`: there `onStatus` with a status would land on the whole list. */
  statuses: readonly PageStatusFilter[];
  /** Go to the list filtered by one of `statuses`, or the whole list for `null`. */
  onStatus(status: PageStatusFilter | null): void;
  /** This type's list opened with New page (mount prefix and `?intent=create` included), for a
   * real `<a>`. ABSENT for a caller who may not author (`cms.canEdit`, e.g. reviewer-only) and
   * while the capabilities are unknown, so an overview never offers a create it would refuse. */
  createHref?: string;
  /** An href for a screen of the editor, mount prefix included. `{ intent: "create" }` on this
   * type's own list (`href("type", { slug }, { intent: "create" })`) opens New page. */
  href: (page: EditorPage, params?: Record<string, string>, opts?: HrefOptions) => string;
  /** Navigate in-app. */
  navigate: (page: EditorPage, params?: Record<string, string>) => void;
}

/** A status tab of a content type's page list (the editor's grouping of page statuses: drafts
 * covers draft, review and rejected). A closed set: widening it later is an addition. */
export type PageStatusFilter = "published" | "drafts" | "archived";

// --- mediaSources --------------------------------------------------------------------------

/**
 * What a media source's browser is handed. See {@link MediaSource}.
 *
 * The source does its own work through its own handlers: it lists what the external system
 * has, and IMPORTS one (the backend copies the file into the deployment's storage and creates
 * an ordinary `cms_media` row), then reports the row's id. The editor never sees the external
 * system, only the id it ends up with, so a field holds exactly what it holds for an upload.
 */
export interface MediaSourceProps {
  /** Call a backend handler as the signed-in editor: the editor's own transport, the same
   * `call` a slot's {@link EditorApi} has. Throws on a refusal, like every editor call. */
  call: EditorApi["call"];
  /** Where it is shown: `"pick"` inside a media field's picker, `"library"` in a dialog opened
   * from the Media screen. */
  mode: "pick" | "library";
  /** The source finished: it created (or found) this `cms_media` id. In `"pick"` the field
   * takes it and the picker closes, exactly as if the file had been chosen from the library; in
   * `"library"` the dialog closes and the library reloads from the top. */
  onDone: (mediaId: string) => void;
  /** Leave without a result. Closes the picker (`"pick"`) or the dialog (`"library"`). */
  onCancel: () => void;
}

/**
 * One place files can come from besides an upload: a DAM, a stock library, another product's
 * asset store. `slots.mediaSources` is a module exporting `mediaSources: readonly MediaSource[]`.
 *
 * Each source is offered wherever an upload is: as a tab beside the library in a media field's
 * picker, and as an action beside Upload on the Media screen, which opens its browser in a
 * dialog. The editor owns those frames (the tabs, the dialog, closing and reloading); the source
 * owns what is inside them. An empty list, the default, is the editor with no sources at all.
 */
export interface MediaSource {
  /** Stable and unique among the sources: the React key and the tab's id. */
  id: string;
  /** The tab's and the action's label, already in the deployment's language. */
  label: string;
  /** The source's browser. Rendered inside an error boundary, so a throw in it costs that tab
   * or dialog, not the editor. */
  Browser: ComponentType<MediaSourceProps>;
  /**
   * Who draws the frame around `Browser` on the Media screen (`mode: "library"`). `"editor"`,
   * the default, puts it in the editor's dialog; `"own"` renders `Browser` alone, for a source
   * that brings its own dialog or sheet, and that source then owns closing (Esc included) and
   * must call `onCancel`. In a media field's picker a source is always a tab, whatever this says.
   */
  frame?: "editor" | "own";
}

// --- mediaUpload ---------------------------------------------------------------------------

/**
 * `slots.mediaUpload`: what happens between choosing files and their being in the library, e.g.
 * a confirmation and a queue with retry (docs/decisions/0001, X3). Export `MediaUpload`, a
 * component or `null`; `null` (the default) is the editor uploading at once, as it always has.
 *
 * Used wherever the editor uploads: the Media screen and a media field's picker (where the last
 * file that uploaded is picked when the slot closes). The slot OWNS its surface (dialog, sheet,
 * inline): the editor mounts it while open and unmounts it on `onClose`. It is never opened for
 * a caller who may not upload.
 */
export interface MediaUploadProps {
  /** The chosen files. May be empty (an upload started from the create menu): the slot then
   * lets the user pick files itself. */
  files: File[];
  /** Upload one file: sign, PUT, register. Safe to call again for the same `File`: a retry after
   * the bytes landed only registers them again, a retry after registration returns the same
   * row. A rejection (a {@link SlotError}) does NOT mean nothing was stored. */
  upload(file: File, opts?: { signal?: AbortSignal; onProgress?(sent: number, total: number): void }): Promise<Media>;
  /** Close. The editor reloads the library whether or not every file succeeded. */
  onClose(): void;
}

// --- account -------------------------------------------------------------------------------

/**
 * What the identity provider said about the signed-in person: the `profile` an OIDC sign-in
 * stores (`mapProfile` in `@pramen/auth`), as `me` returns it.
 *
 * Parsed once, where `me` arrives, so a slot reads it without checking it again: `name` is a
 * non-empty string or absent, and `picture` an absolute `https:` URL (safe for `<img src>`) or
 * absent. Anything else a deployment mapped is passed through under its own key, as JSON.
 * Absent altogether for a session that never signed in through OIDC.
 */
export interface AccountProfile {
  name?: string;
  picture?: string;
  [key: string]: JsonValue | undefined;
}

/** The signed-in identity, as the server resolved it (`me`). `userId` is the account key,
 * which is a username or an email, not a display name: prefer `profile.name` for that. */
export interface AccountIdentity {
  userId?: string;
  roles?: string[];
  profile?: AccountProfile | null;
}

/** One deployment row of the account menu (`accountMenu` in the shell config, or
 * `navHooks.accountMenu`), already filtered for this session and wrapped in the unsaved-changes
 * guard. Render it and call `onSelect`; `id` is stable, use it as the key. */
export interface AccountMenuRow {
  id: string;
  label: string;
  icon?: NavGlyph;
  /** Navigates, through the guard. Returns whether it went (false when the reader chose to
   * stay on a screen with unsaved changes), so a menu that closes itself can stay open. */
  onSelect: () => boolean;
}

/**
 * `slots.account`: the account cluster at the end of the chrome, the avatar and what opens
 * from it. Export `AccountMenu`.
 *
 * Both chromes render it: the topbar at the right end of the bar (`compact`) and in its
 * small-viewport menu, the sidebar at the foot of the rail. Whatever it renders, it owns the
 * session's way to the theme, Settings and sign-out, so a replacement that drops one of them
 * drops it from the editor.
 */
export interface AccountMenuProps {
  /** `null` until the `me` call has answered. */
  me: AccountIdentity | null;
  /** The current theme, as the editor names it. */
  theme: string;
  /** The topbar's shape: a bare avatar, no name beside it. */
  compact: boolean;
  /** The deployment's own rows, in order. Usually empty. */
  items: readonly AccountMenuRow[];
  /** Toggle light and dark. */
  onTheme: () => void;
  /** Open Settings, through the guard. Returns whether it went. */
  onSettings: () => boolean;
  /** Sign out. Returns whether it went. */
  onSignOut: () => boolean;
}

// --- nav -----------------------------------------------------------------------------------

/** What the nav hooks are given: the nav exactly as the editor built it for this session. */
export interface NavContext {
  /** The grouped nav, in order, BEFORE any transform. */
  sections: NavSection[];
  /** The key of the entry lit for the current route, or `""`. On a deployment split by content
   * type, while a page is open (`/pages/:id`) it is that page's type, `type:<slug>`, once the
   * page has loaded (it was `""` before). `transformNav` and an account-menu row's `visible`
   * see it, and the chrome's breadcrumb takes its section from it. */
  active: string;
  isAdmin: boolean;
  /** The signed-in user as the server resolved them. `null` while that call is in flight. */
  me: { userId?: string; roles?: string[] } | null;
}

/** What `transformNav` returns: the nav to render and the key to light in it. */
export interface NavTransform {
  sections: NavSection[];
  active: string;
}

/** An extra row in the account menu that opens a screen of the editor. */
export interface AccountMenuItem {
  label: string;
  page: EditorPage;
  params?: Record<string, string>;
  /** One of the nav's glyphs, so the row lines up with Settings and Sign out. Unset leaves the
   * icon column empty. */
  icon?: NavGlyph;
  /** Show the row only when the nav the editor built (before `transformNav`) has an entry with
   * this key, e.g. `"types"`, which exists only for a session that may author the schema.
   * This is how runtime config states a capability, since it cannot carry a function. */
  requiresNav?: string;
  /** Show the row only when this returns true. Build-time only (`slots.nav`). */
  visible?: (context: NavContext) => boolean;
}

/**
 * `slots.nav`: hooks over the nav both chromes render. Export `navHooks`.
 *
 * Both are optional; `{}` is the editor as it ships.
 */
export interface NavHooks {
  /**
   * Rename, hide, reorder or regroup entries, and move the highlight to match.
   *
   * Runs on every render of the layout, so keep it pure and cheap. Return NEW objects rather
   * than mutating `sections`: the input is also what `requiresNav` is checked against. Moving
   * `active` is how a hidden entry's route keeps something lit: hide `type:events` in favour
   * of `app:events`, and light `app:events` while `type:events` is the route. An entry left
   * with no sections is fine; an empty section is dropped. If it throws, the editor logs it
   * and renders the nav untransformed rather than taking the admin down.
   *
   * A custom screen shown as a SECTION of a content type's list (`section` on `adminPage()` /
   * `adminPanel()`, docs/decisions/0001, X5) has NO `app:<slug>` entry in `sections` while its
   * parent list is rendered: it is reached through that list's tabs, and its address lights the
   * type's entry (`type:<slug>`). A transform or a `requiresNav` naming `app:<slug>` sees it
   * only when the parent is not rendered.
   */
  transformNav?: (context: NavContext) => NavTransform;
  /** Rows added to the account menu, after the theme toggle and before Settings. Appended to
   * any the shell's runtime config declares (`accountMenu`). */
  accountMenu?: readonly AccountMenuItem[];
}
