// Create intents (docs/decisions/0001, X7): a link that says what to do on arrival, e.g.
// `/types/news?intent=create` opens New page on that type's list. The general replacement for
// a theme rewriting the editor to listen for `?create=1` and a window event.
//
// Rules, from the decision record:
// - A screen ACCEPTS a fixed set of intent names; anything else is dropped, never delivered.
// - The intent is CLEARED from the URL at delivery with a router `replace` that keeps every
//   other parameter and the fragment, so a reload or Back does not open the dialog again.
// - The same intent twice (a create menu used on a screen that already had it) is two
//   deliveries: clearing on delivery means the next link carries it anew.
// - Only screens that call `useIntent` act on one; elsewhere the parameter is inert.

import { useRoute, useRouter, useSearchParams } from "@buzola/router";
import { useEffect, useRef } from "react";

/** The query parameter an intent travels in. */
export const INTENT_PARAM = "intent";

/** An href with its intent SET (replacing one it already carried), keeping the rest of its
 * query and its fragment. */
export function withIntent(href: string, intent: string): string {
  const hashAt = href.indexOf("#");
  const beforeHash = hashAt === -1 ? href : href.slice(0, hashAt);
  const fragment = hashAt === -1 ? "" : href.slice(hashAt);
  const queryAt = beforeHash.indexOf("?");
  const path = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  const params = new URLSearchParams(queryAt === -1 ? "" : beforeHash.slice(queryAt + 1));
  params.set(INTENT_PARAM, intent);
  return `${path}?${params.toString()}${fragment}`;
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
 * What a screen does with the intent in its URL.
 *
 * - `none`: there is none.
 * - `wait`: whether the caller may use it is not known yet (`enabled === "pending"`, e.g. the
 *   capability probe has not answered): neither delivered nor cleared, decided once it is known.
 *   Clearing here would lose an author's intent on a cold load; delivering would act on the
 *   fail-open default for a caller who may turn out not to be allowed.
 * - `deliver`: accepted and allowed: clear it and act.
 * - `drop`: not accepted, or not allowed: clear it, do nothing.
 */
export function intentStep(intent: string | null, accepts: readonly string[], enabled: boolean | "pending"): "none" | "wait" | "deliver" | "drop" {
  if (intent === null) return "none";
  if (enabled === "pending") return "wait";
  return enabled && accepts.includes(intent) ? "deliver" : "drop";
}

/**
 * Deliver an intent to the screen that is mounted, once, and clear it from the URL.
 *
 * `accepts` is the set this screen acts on; `onIntent` runs for one of them. `enabled` says
 * whether this caller may act (`false` drops the intent, `"pending"` waits; see `intentStep`).
 */
export function useIntent(accepts: readonly string[], onIntent: (name: string) => void, enabled: boolean | "pending" = true): void {
  const intent = intentFrom(useSearchParams<Record<string, string | string[]>>());
  const router = useRouter();
  const { pathname } = useRoute();
  // The latest handler, so a re-render does not re-deliver and the effect needs no deps on it.
  const handler = useRef(onIntent);
  handler.current = onIntent;
  // What was last acted on, so a second run of the same effect (React StrictMode in a dev
  // build) neither replaces nor delivers twice.
  const handled = useRef<string | null>(null);
  useEffect(() => {
    const step = intentStep(intent, accepts, enabled);
    if (step === "none" || step === "wait") return;
    const key = `${pathname}?${intent}`;
    if (handled.current === key) return;
    handled.current = key;
    const search = typeof window === "undefined" ? "" : window.location.search;
    const hash = typeof window === "undefined" ? "" : window.location.hash;
    router.navigate(`${pathname}${searchWithoutIntent(search)}${hash}`, { replace: true });
    if (step === "deliver") handler.current(intent!);
    // `accepts` is a literal list per screen; keyed on the intent, where it arrived and whether
    // the caller may act.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent, pathname, enabled]);
  // Once the URL no longer carries it, the next link with the same intent is a new delivery.
  useEffect(() => {
    if (intent === null) handled.current = null;
  }, [intent]);
}
