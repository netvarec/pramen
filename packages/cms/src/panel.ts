// A custom admin PANEL: a project's own React screen, rendered inside the editor's chrome
// at a real route with a real nav entry.
//
// WHY A SECOND KIND, WHEN `adminPage()` EXISTS
//
// Block Kit (`adminPage()`) is a server-driven vocabulary: the handler returns JSON, the
// editor renders it, and the whole page comes back on every interaction. That is exactly
// right for a list-and-form screen, and it is the reason no project JavaScript runs in the
// admin. But the properties that make it safe are the same ones that cap it: an input
// cannot fire an interaction, every control is disabled for the round trip (so focus and
// caret are lost on each keystroke that matters), a table row cannot expand, and there is
// no link, no redirect, no dialog, no autofocus and no date input. Those are not gaps to
// patch one element at a time; a screen that needs local interaction needs local code.
//
// The alternative a project reaches for when Block Kit runs out is what this replaces: a
// standalone React SPA served next to the editor with the chrome rebuilt by hand. It goes
// out of the application, it does not have the same layout, and every chrome fix has to be
// made twice.
//
// So a panel is the SAME registry entry as a Block Kit page with the render moved to the
// browser. Same slug space, same `/apps/:slug` route, same "Apps" band in the nav, and,
// the part that matters, the same server-side role filter: a panel the caller may not open
// is absent from `listAdminPages`, so there is no nav entry to click and no route to reach.
//
// WHAT LIVES WHERE. The server owns everything a nav entry is made of (slug, label, icon,
// position, roles); the browser bundle owns only the component. That split is deliberate:
// if the bundle declared the label and the position, a client that failed to load would
// take the nav entry with it, and a client that loaded would be declaring its own placement
// with nothing to check it against. A panel whose bundle never registers is a listed entry
// that renders a diagnostic, which is a legible failure, rather than a section that
// silently ceases to exist.
//
// WHAT IS GIVEN UP. Block Kit's headline property is that no project JavaScript ever runs in
// the admin (#33). A panel gives that up, deliberately and only where a deployment asks for
// it: the bundle runs in the editor's own page with the editor's own session in scope, so it
// can read the stored token and call anything the caller can. `roles` below and the ACL still
// bound what the SERVER will do, and `PanelApi` is a small surface to write against, but
// neither is a sandbox: a panel is part of the admin, not a guest in it. That is the reason
// `adminPage()` remains the first thing to reach for and this the second.
//
// The same reconciliation is written from the other side at the top of `blockkit.ts`: why
// "do not ship the component tree" and this are one position rather than two, and which of
// the pair to reach for first. Read together; changing one without the other leaves the
// framework arguing with itself.
//
// A LEAF module, like `href.ts` and `nav.ts`: `blockkit.ts` imports it to widen the
// registry, and it imports nothing back.

/** One custom admin panel: a nav entry the browser bundle fills in.
 *
 * There is no `render` here and there is not meant to be one: the rendering half is a
 * React component the deployment's panel bundle registers under the same `slug`. Everything
 * that decides whether the entry EXISTS is here, on the server, where it can be enforced.
 */
export interface AdminPanelDef {
  /** Discriminates a panel from an `AdminPageDef` in the one registry they share. Set by
   * {@link adminPanel}; it is a required field rather than an inferred one so a hand-built
   * object literal cannot be a half-declared panel. */
  readonly kind: "panel";
  /** URL + registry key: served at `/apps/:slug` in the editor, and the id the browser
   * bundle registers its component under. */
  readonly slug: string;
  /** Nav label. */
  readonly label: string;
  /** Optional nav icon (emoji or short string). */
  readonly icon?: string;
  /** Where it sits in the nav. See `NAV_ORDER`. Defaults to `NAV_ORDER.adminPages`. */
  readonly navOrder?: number;
  /** Roles that may open it. Defaults to the deployment's `editorRoles`, exactly as a Block
   * Kit page's does: one registry, one gate.
   *
   * This is the ONLY authorization a panel gets for free. A panel's own code runs in the
   * browser, so every call it makes is an ordinary RPC under the caller's own identity and
   * ACL; this list decides who is shown the screen, not what the screen may do. */
  readonly roles?: readonly string[];
  /** Show it as a section (a tab) under a parent screen too. See {@link AdminSectionDef}. */
  readonly section?: AdminSectionDef;
  /** Intents this panel accepts (`?intent=<name>`), e.g. `{ create: { label: "New venue" } }`.
   * See {@link AdminIntentDef}. */
  readonly intents?: Readonly<Record<string, AdminIntentDef>>;
}

/**
 * An intent a custom screen accepts (docs/decisions/0001, X7): a link to the screen with
 * `?intent=<name>` asks it to start that action on arrival (e.g. open its "new" form), and a
 * create menu lists it. Declared here so the editor delivers only what the screen handles.
 */
export interface AdminIntentDef {
  /** The menu label, already in the deployment's language ("New venue"). */
  readonly label: string;
  /** Who may use it. Defaults to the screen's own `roles`; set it narrower when opening the
   * screen is not the right to create in it. Only callers who may open the screen are ever
   * offered it, whatever this lists. It decides what is OFFERED and delivered: the action the
   * screen then runs is an ordinary call under the caller's own ACL. */
  readonly roles?: readonly string[];
}

/**
 * Where a custom screen ALSO appears as a section, a tab under a parent screen
 * (docs/decisions/0001, X5): `{ contentType: "page" }` puts it under that content type's page
 * list, beside the status tabs, labelled with the screen's own `label`.
 *
 * Exactly one parent key, so a later parent kind (`{ collection }`) is an addition rather than
 * a change. The parent is DATA (a content type can be renamed or deleted, and its list exists
 * only on a deployment split by type), so the editor keeps the screen in the main nav whenever
 * the parent is not rendered; the section is never the only way in.
 */
export interface AdminSectionDef {
  /** The slug of the content type whose page list carries the section. */
  readonly contentType: string;
}

/** The parent keys a section may name. One per section; see {@link AdminSectionDef}. */
export const ADMIN_SECTION_PARENTS = ["contentType"] as const;

/**
 * Declare a custom admin panel. Spread the result into `createAdminPageHandlers` alongside
 * any `adminPage()`s:
 *
 *   const curation = adminPanel("curation", {
 *     label: "Curation",
 *     icon: "🎛",
 *     navOrder: NAV_ORDER.media + 10,
 *     roles: ["editor", "admin"],
 *   });
 *
 *   handlers = { ...createAdminPageHandlers([desk, curation], { editorRoles }) };
 *
 * The matching component is registered by the deployment's panel bundle. See the
 * "Custom admin panels" section of the CMS docs.
 */
export function adminPanel(slug: string, opts: Omit<AdminPanelDef, "slug" | "kind">): AdminPanelDef {
  return { ...opts, kind: "panel", slug };
}

/** Whether a registry entry is a panel (and so has no server-side render).
 *
 * Reads the discriminant rather than testing for the ABSENCE of `render`: "no render" is
 * also what a malformed page looks like, and `validateAdminPages` has to be able to tell a
 * panel from a page someone forgot to finish. */
export function isAdminPanel(def: { readonly kind?: string }): def is AdminPanelDef {
  return def.kind === "panel";
}
