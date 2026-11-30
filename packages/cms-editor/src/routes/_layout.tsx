// Root layout: the persistent chrome wrapped around every route via <Outlet />. The active
// section is derived from the current path, so a deep link or refresh lands with the right
// item lit.
//
// This module DERIVES; it does not draw. Two chromes render the same nav: the default
// sidebar rail (`chrome-sidebar.tsx`) and the Graphic Standard topbar (`chrome-topbar.tsx`),
// chosen per deployment by `CHROME_LAYOUT`, and both are handed the same props
// (`ChromeProps` in `chrome-shared.tsx`): the grouped nav, what is lit, the breadcrumb, and
// callbacks that are already wrapped in the unsaved-changes guard.
//
// The split is what keeps the two from drifting. Deciding where a nav entry goes, what it
// lights and what happens when it is clicked is subtle and shared (the order rule in
// `nav.ts`, the percent-decoding in `segmentAt`, the guard on every way out, the same-tab
// containment rules in `mount.ts`); the difference between the chromes is markup. Adding a
// third shape means writing a component, not re-deriving state.

import { Outlet, useNavigate, useRoute, useRouter, type BuzolaPageMap } from "@buzola/router";
import { useCallback, useState } from "react";
import { guardNavigation, useApp } from "../app-context";
import { BreadcrumbProvider, NavSectionProvider } from "../breadcrumb";
import { CHROME_LAYOUT } from "../chrome";
import { createRoutes } from "../create-destinations";
import { CreateMenu } from "../create-menu";
import { OpenCreateMenuContext } from "../create-menu-context";
import { withIntent } from "../intents";
import { ErrorBanner, SidebarChrome } from "../chrome-sidebar";
import { TopbarChrome } from "../chrome-topbar";
import type { AccountMenuEntry, ChromeProps, NavRoute } from "../chrome-shared";
import { pagesHidden, splitsByType } from "../components";
import { opensInSameTab } from "../mount";
import { setTheme, useTheme } from "../theme";
import { accountMenuFor, activeNavKey, applyNavTransform, buildNav, navSections, navSectionsAreLabelled, readAccountMenuConfig, resolveAccountMenu, type AccountMenuHost, type ExtraNavLink } from "../nav";
import { navHooks } from "../nav-hooks";
import type { CreateDestination, EditorPage, NavContext } from "../slots";

/** `EditorPage` (the public contract's list of screens, in `slots.ts`) and the router's own
 * page map must be the same set, in BOTH directions: a page missing from the contract cannot
 * be named by a theme, and a page in the contract that the router lacks is an account-menu
 * row that navigates nowhere. Written out there so a theme's typecheck needs no route table;
 * proved here, where the route table is in the program, so the two cannot drift. */
type Assert<T extends true> = T;
export type EditorPagesMatchRouter = Assert<
  [EditorPage] extends [keyof BuzolaPageMap] ? ([keyof BuzolaPageMap] extends [EditorPage] ? true : false) : false
>;

/** Account-menu rows from the shell's runtime config, resolved once per page load like
 * `CHROME_LAYOUT`. A theme's rows (`navHooks.accountMenu`) follow them. */
const CONFIGURED_ACCOUNT_MENU = resolveAccountMenu(readAccountMenuConfig(globalThis as AccountMenuHost));

// `segmentAt` and the lit-entry rule live in `nav.ts`, where they are tested.
export { segmentAt } from "../nav";

export default function RootLayout() {
  const { isAdmin, me, collections, adminPages, contentTypes, cms, cmsReady, error, reconfigure, confirmNavigation } = useApp();
  const navigate = useNavigate();
  const { pathname } = useRoute();
  const router = useRouter();

  // Every chrome action is a way OUT of the current screen, so it runs through that screen's
  // unsaved-changes guard first (the page editor registers one; with no guard registered
  // this is a pass-through). In-app navigation fires no `beforeunload`, so without this the
  // chrome silently discards unsaved edits. An `extraNav` link that opens a NEW tab leaves
  // this document alone and needs no guard; one honoured as `_self` is a real cross-document
  // navigation, so it takes the guard too (in the chrome, which owns the anchor).
  // `beforeunload` is not a fallback for it: only `PageEditor` registers one, so a dirty
  // CollectionEditor form would otherwise be discarded with no prompt of any kind.
  // Returns whether it went, which a chrome that dismisses itself on click needs. See the
  // note on `ChromeProps`.
  const guarded = (go: () => void) => guardNavigation(confirmNavigation, go);

  // Dark mode. The choice lives in `theme.ts` rather than here: podoba's tokens flip under
  // `[data-theme="dark"]` on the document root, `main.tsx` applies the stored one before the
  // first paint, and a PANEL is handed the same value: three readers, so one store.
  const theme = useTheme();

  // The nav key a mounted screen published because its route cannot say it (see
  // `useNavSection`): the page editor publishes `type:<slug>` of the page it loaded.
  const [detailSection, setDetailSection] = useState<string | null>(null);
  // The lit entry, from the path and that published key. See `activeNavKey`.
  const active = activeNavKey(pathname, detailSection);

  // Host-configured links to companion tools (e.g. a curation page), from the shell.
  const extraNav: ExtraNavLink[] = typeof window !== "undefined" ? window.PRAMEN_CMS_EDITOR?.extraNav ?? [] : [];
  // Collections-only deployments hide the block/page builder entirely.
  const hidePages = pagesHidden();
  // Same rule as the landing redirect and the page editor's back target. See `splitsByType`.
  const splitByType = splitsByType(contentTypes, cms, hidePages);
  const nav = buildNav({ collections, adminPages, contentTypes, cms, hidePages, splitByType, isAdmin, extraNav });
  // A deployment's say over the nav (`slots.nav`, see `nav-hooks.ts`), applied HERE so both
  // chromes, the breadcrumb and the account menu all read the one transformed answer. The
  // context is the nav as built, which is also what `requiresNav` is checked against.
  const navContext: NavContext = { sections: navSections(nav), active, isAdmin, me };
  const { sections, active: lit } = applyNavTransform(navHooks, navContext);
  const labelled = navSectionsAreLabelled(sections);
  // The section half of the breadcrumb, and the way back to its list. Taken from the entry
  // that is LIT rather than re-derived from the path: the nav already answered "where am I",
  // and a second answer computed differently is a second answer that can disagree. Looked up
  // in the TRANSFORMED nav, so a renamed entry is named by its new label and a remapped
  // highlight brings its crumb with it.
  const activeEntry = sections.flatMap((s) => s.entries).find((e) => e.key === lit);
  const sectionCrumb: NavRoute | undefined = activeEntry?.kind === "route" ? activeEntry : undefined;
  // …and the detail half, published by whatever screen is mounted (see `breadcrumb.tsx`).
  const [crumb, setCrumb] = useState<string | null>(null);
  // Whether the create menu is open (below). The opener is stable so a header's memo holds.
  const [createOpen, setCreateOpen] = useState(false);
  const openMenu = useCallback(() => setCreateOpen(true), []);

  // See `opensInSameTab`. The rules live in `mount.ts` beside the containment they depend
  // on; what this supplies is the URL the BROWSER will resolve a relative href against: the
  // current document, not the origin. Empty when there is no `window`, which makes every
  // href unparseable and so degrades to the safe new-tab default.
  const basePath = router.basePath;
  const documentUrl = typeof window !== "undefined" ? window.location.href : "";

  /** Navigate to a nav entry, through the guard. Not inlined into `chrome` below because
   * buzola's `navigate` is typed off the generated page map and an entry's `page`/`params`
   * are the untyped halves of a runtime-built list, so the casts belong in one place. */
  const onGo = (entry: NavRoute): boolean =>
    guarded(() => navigate(entry.page as never, entry.params ? ({ params: entry.params } as never) : (undefined as never)))();

  // The deployment's account-menu rows, filtered for this session and made into guarded
  // navigations, so a chrome renders them without knowing what any of them is.
  const accountItems: AccountMenuEntry[] = accountMenuFor([...CONFIGURED_ACCOUNT_MENU, ...(navHooks.accountMenu ?? [])], navContext).map((item, i) => ({
    id: `extra:${i}`,
    label: item.label,
    ...(item.icon ? { icon: item.icon } : {}),
    onSelect: guarded(() => navigate(item.page as never, item.params ? ({ params: item.params } as never) : (undefined as never))),
  }));

  const chrome: ChromeProps = {
    sections,
    labelled,
    active: lit,
    sectionCrumb,
    crumb,
    me,
    theme,
    onTheme: () => setTheme(theme === "dark" ? "light" : "dark"),
    onSettings: guarded(() => navigate("settings")),
    onSignOut: guarded(reconfigure),
    onHome: guarded(() => navigate("home")),
    accountItems,
    onGo,
    // Fail-soft like `applyNavTransform`: an entry naming an unknown page or missing a param
    // (a theme's `transformNav`) makes `buildPagePath` throw, and at render that would take the
    // whole layout down. Such an entry gets an inert `#` href and still fails only on click,
    // as it did when entries were buttons.
    routeHref: (entry) => {
      try {
        return router.buildPagePath(entry.page, entry.params);
      } catch (e) {
        console.error(`pramen/cms-editor: nav entry "${entry.key}" has no route: ${e instanceof Error ? e.message : String(e)}`);
        return "#";
      }
    },
    homeHref: router.buildPagePath("home"),
    sameTab: (link) => opensInSameTab(link.href, link.target, basePath, documentUrl),
    confirmNavigation,
    children: (
      <>
        {error ? <ErrorBanner error={error} /> : null}
        <NavSectionProvider publish={setDetailSection}>
          <BreadcrumbProvider publish={setCrumb}>
            <Outlet />
          </BreadcrumbProvider>
        </NavSectionProvider>
      </>
    ),
  };

  // The create menu (`slots.createMenu`, docs/decisions/0001, X7): rendered ONCE, here, with
  // the destinations decided in `create-destinations.ts`. With no slot (the default) or nothing
  // this caller can create, there is no menu and no opener, so no header shows a trigger.
  const destinations: CreateDestination[] = CreateMenu
    ? createRoutes({ contentTypes, collections, adminPages, isAdmin, canEdit: cms.canEdit, cmsReady, hidePages, splitByType }).map((r) => {
        const href = withIntent(router.buildPagePath(r.page, r.params), r.intent);
        return {
          id: r.id,
          kind: r.kind,
          label: r.label,
          href,
          go: () => {
            const went = guarded(() => router.navigate(router.stripBasePath(href)))();
            if (went) setCreateOpen(false);
            return went;
          },
        };
      })
    : [];
  const openCreateMenu = CreateMenu && destinations.length > 0 ? openMenu : undefined;

  // The metrics every sticky offset below the chrome is measured against come from `app.css`,
  // keyed off the root attribute `main.tsx` writes; see `chrome.ts`.
  return (
    <OpenCreateMenuContext.Provider value={openCreateMenu}>
      {CHROME_LAYOUT === "topbar" ? <TopbarChrome {...chrome} /> : <SidebarChrome {...chrome} />}
      {CreateMenu && openCreateMenu ? <CreateMenu destinations={destinations} isOpen={createOpen} onOpenChange={setCreateOpen} /> : null}
    </OpenCreateMenuContext.Provider>
  );
}
