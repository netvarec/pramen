// Sections under a content type's page list (docs/decisions/0001, X5): a custom admin screen
// that declares `section: { contentType }` is shown as a tab under that type's list, after the
// status tabs, at `/types/:slug?section=<screen slug>`.
//
// The parent is DATA. `/types/:slug` exists only on a deployment split by content type and not
// under `hidePages`, and a type can be renamed or deleted, so a section is only ever a SECOND
// way in: while its parent is not rendered, the screen stays in the main nav at `/apps/:slug`
// exactly as before. While it is, the screen leaves the nav and `/apps/:slug` redirects to its
// one canonical address, so bookmarks, `extraNav` links and the lit nav entry agree.
//
// Pure and free of React, so a test hands it plain values.

import type { AdminPageMeta, ContentType } from "./types";

/** The query parameter a section travels in. */
export const SECTION_PARAM = "section";

/** What decides whether a type's list is on screen to carry sections. */
export interface SectionParentContext {
  /** `null` until the server has answered. */
  contentTypes: ContentType[] | null;
  /** `splitsByType(...)`: one list per content type. */
  splitByType: boolean;
  /** `pagesHidden()`. */
  hidePages: boolean;
}

/** Whether a screen is shown as a section right now: it declares a parent, and that parent's
 * list is rendered. False until the content types are known, so a cold load keeps the screen
 * in the nav rather than losing it while they load. */
export function shownAsSection(meta: AdminPageMeta, ctx: SectionParentContext): boolean {
  const parent = meta.section?.contentType;
  if (!parent || ctx.hidePages || !ctx.splitByType || ctx.contentTypes === null) return false;
  return ctx.contentTypes.some((c) => c.slug === parent);
}

/** The screens shown as sections under one type, in `navOrder` (stable: equal orders keep the
 * server's order). */
export function sectionsOf(adminPages: readonly AdminPageMeta[], typeSlug: string): AdminPageMeta[] {
  return adminPages
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => p.section?.contentType === typeSlug)
    .sort((a, b) => (a.p.navOrder ?? 0) - (b.p.navOrder ?? 0) || a.i - b.i)
    .map(({ p }) => p);
}

/** A section's key among the list's tabs, namespaced so a screen called `published` cannot
 * collide with the status tab of that name. */
export function sectionTabKey(slug: string): string {
  return `section:${slug}`;
}

/** The screen slug a tab key names, or `null` for a status tab. */
export function sectionFromTabKey(key: string): string | null {
  return key.startsWith("section:") ? key.slice("section:".length) : null;
}

/**
 * Where a tab of a type's list goes, as the query string to navigate to (`""` = the bare
 * address), and whether it REPLACES the history entry.
 *
 * - `overview` (with `slots.typeOverview`): the bare address.
 * - a section: `?section=<slug>`, keeping the rest of the query but the status filter.
 * - a status tab: `?status=<key>`; "All" is the bare address, unless an overview owns it, then
 *   `?status=all`.
 *
 * The overview and the sections are other SCREENS, so moving to or from one pushes an entry;
 * a status change within the list is a filter, so it replaces one.
 */
export function typeTabTarget(key: string, active: string, opts: { overview: boolean; search: string }): { search: string; replace: boolean } {
  const onScreen = sectionFromTabKey(active) !== null || active === "overview";
  const section = sectionFromTabKey(key);
  if (section !== null) return { search: searchWithSection(opts.search, section), replace: sectionFromTabKey(active) !== null };
  if (key === "overview") return { search: "", replace: false };
  return { search: key === "all" && !opts.overview ? "" : `?status=${encodeURIComponent(key)}`, replace: !onScreen };
}

/**
 * The address an intent on the overview should move to, or `null` to stay. With an overview the
 * bare address IS the overview, and the list (which delivers `?intent=create`) does not mount
 * there; and once the intent is cleared, the bare address would bring the overview back over
 * the dialog it opened. So an intent with no status goes to `?status=all`, keeping the rest.
 */
export function overviewIntentTarget(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!params.get("intent") || params.has("status") || params.has(SECTION_PARAM)) return null;
  params.set("status", "all");
  return `?${params.toString()}`;
}

/** The query string for a section, keeping every other parameter except the status filter,
 * which belongs to the list the section replaces. */
export function searchWithSection(search: string, slug: string): string {
  const params = new URLSearchParams(search);
  params.delete("status");
  params.set(SECTION_PARAM, slug);
  return `?${params.toString()}`;
}
