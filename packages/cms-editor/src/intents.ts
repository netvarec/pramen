// Create intents (docs/decisions/0001, X7): a link that says what to do on arrival, e.g.
// `/types/news?intent=create` opens New page on that type's list. The general replacement for
// a theme rewriting the editor to listen for `?create=1` and a window event.
//
// Rules, from the decision record:
// - A screen ACCEPTS a fixed set of intent names; anything else is dropped, never delivered.
// - The intent is CLEARED from the URL at delivery with a router `replace` that keeps every
//   other parameter, so a reload or Back does not open the dialog again.
// - The same intent twice (a create menu used on a screen that already had it) is two
//   deliveries: clearing on delivery means the next link carries it anew.

import { useRoute, useRouter, useSearchParams } from "@buzola/router";
import { useEffect, useRef } from "react";

/** The query parameter an intent travels in. */
export const INTENT_PARAM = "intent";

/** An href with an intent added, keeping any query it already has. */
export function withIntent(href: string, intent: string): string {
  const hash = href.indexOf("#");
  const base = hash === -1 ? href : href.slice(0, hash);
  const fragment = hash === -1 ? "" : href.slice(hash);
  return `${base}${base.includes("?") ? "&" : "?"}${INTENT_PARAM}=${encodeURIComponent(intent)}${fragment}`;
}

/** The intent a parsed query carries: one non-empty string, else `null` (absent, empty, or
 * repeated, which no link this editor builds would produce). */
export function intentFrom(search: Record<string, string | string[] | undefined>): string | null {
  const raw = search[INTENT_PARAM];
  return typeof raw === "string" && raw !== "" ? raw : null;
}

/** The query string with the intent removed, `?` included when anything is left. */
export function searchWithoutIntent(search: string): string {
  const params = new URLSearchParams(search);
  params.delete(INTENT_PARAM);
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}

/**
 * Deliver an intent to the screen that is mounted, once, and clear it from the URL.
 *
 * `accepts` is the set this screen acts on; `onIntent` runs for one of them. An intent outside
 * the set (or any intent while `enabled` is false, e.g. a caller who may not create) is cleared
 * and dropped.
 */
export function useIntent(accepts: readonly string[], onIntent: (name: string) => void, enabled = true): void {
  const intent = intentFrom(useSearchParams<Record<string, string | string[]>>());
  const router = useRouter();
  const { pathname } = useRoute();
  // The latest handler, so a re-render does not re-deliver and the effect needs no deps on it.
  const handler = useRef(onIntent);
  handler.current = onIntent;
  useEffect(() => {
    if (intent === null) return;
    const search = typeof window === "undefined" ? "" : window.location.search;
    router.navigate(`${pathname}${searchWithoutIntent(search)}`, { replace: true });
    if (enabled && accepts.includes(intent)) handler.current(intent);
    // `accepts` is a literal list per screen; keyed on the intent and where it arrived.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent, pathname, enabled]);
}
