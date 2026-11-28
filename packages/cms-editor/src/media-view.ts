// Which view of the media library is on screen (docs/decisions/0001, X2), kept in the URL as
// `?view=overview|all|<kind>` so a reload and the way back keep it.
//
// - `overview`: the `mediaOverview` slot, when the deployment has one. It is then the default.
// - `all`: the whole grid. The default without an overview. Separate from the overview: "All"
//   is the grid of every file, not a summary of them.
// - a kind: the grid narrowed to it, as the kind chips (or tabs) always did.
//
// With the kind control hidden (`hideControls: ["mediaFilters"]`) there is one view, the plain
// grid, whatever the URL says: a view nobody can leave is a filter nobody can see.
//
// Pure and free of React, so a test hands it plain values.

import { MEDIA_KINDS, type MediaKind } from "./types";

export const MEDIA_VIEW_PARAM = "view";

export type MediaView = "overview" | "all" | MediaKind;

/** The view a URL asks for, given what this deployment offers. Anything unknown is the default. */
export function parseMediaView(raw: unknown, opts: { overview: boolean; kindControl: boolean }): MediaView {
  if (!opts.kindControl) return "all";
  const fallback: MediaView = opts.overview ? "overview" : "all";
  if (raw === "overview") return fallback;
  if (raw === "all") return "all";
  if (typeof raw === "string" && (MEDIA_KINDS as readonly string[]).includes(raw)) return raw as MediaKind;
  return fallback;
}

/** The kind a view narrows the grid to: `null` for the whole library (and for the overview,
 * which shows no grid). */
export function viewKind(view: MediaView): MediaKind | null {
  return view === "overview" || view === "all" ? null : view;
}

/** The query string for `view`, keeping every other parameter. The default view is written as
 * no parameter, so the plain `/media` stays the plain `/media`. */
export function searchWithView(search: string, view: MediaView, opts: { overview: boolean }): string {
  const params = new URLSearchParams(search);
  const fallback: MediaView = opts.overview ? "overview" : "all";
  if (view === fallback) params.delete(MEDIA_VIEW_PARAM);
  else params.set(MEDIA_VIEW_PARAM, view);
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}
