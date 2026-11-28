// The DEFAULT chrome: a sidebar rail beside a slim app bar.
//
// The nav is a SIDEBAR, not the topbar row it used to be. The podoba/Graphic Standard topbar
// is a brand-left / few-tabs-right bar, and this admin outgrew it: Pages, one tab per
// content type, N collections, Media, Menus, Taxonomies, Widgets, Redirects, Apps, Types,
// Users, Settings and any host links is a dozen-plus destinations, which on a 1280px screen
// left the tabs a dense unlabelled ribbon and below that a horizontal scroller: a nav whose
// items you have to scroll to discover. A column has room for all of them AT ONCE, plus an
// icon per row and headings that group them (see `navSections`), which is the same
// information in a shape that can be scanned rather than read.
//
// It is shaped like NOTION's rail, which is the shape this kind of nav has converged on and
// the one an editor already knows how to read:
//
//   - a GROUND of its own (the rail is `surface-card`, the content `surface`) so the two
//     regions separate without a rule between them. In DARK the two tokens are the same
//     colour by design (podoba flattens the card onto the surface), so there the hairline
//     does the separating; that is why the border is unconditional and the tone is not.
//   - DENSE rows: 13px label, 15px icon, ~26px tall. The rail is a list to scan, not a strip
//     of buttons to aim at, and the podoba pill (`rounded-full`, `py-2`) is the latter.
//   - COLLAPSIBLE groups. This is the "hide some of it in a submenu" answer, without the
//     click a submenu costs on the way IN: everything is one click away by default, and a
//     deployment that never touches Site or System folds them away for good (persisted).
//
// Everything else stays podoba: rows are still `Button variant="ghost"`, the type is
// `text-compact`, and every colour is a token (`surface-card` / `surface-muted` / `fg-muted`
// / `border`). What changed is the chrome's LAYOUT and DENSITY, not the design system.
//
// `chrome-topbar.tsx` is the other shape, for the deployment that wants the row back. See
// the note on `ChromeLayout` in `chrome.ts` for when that is the right call.

import { useEffect, useState } from "react";
import { Button, Card, Text } from "@podoba/react";
import { APP_BAR_H, BELOW_CHROME_PAD } from "./chrome";
import { AccountMenu } from "./account-menu";
import { MD_BREAKPOINT, NavIconSlot, routedClick, useMediaQuery, type ChromeProps } from "./chrome-shared";
import { BRAND } from "./brand";
import { useI18n } from "./i18n";
import {
  GroupFoldedIcon,
  GroupFoldedIcon as CrumbSeparatorIcon,
  GroupOpenIcon,
  MenuToggleIcon,
  RailToggleIcon,
} from "./icons";
import { NAV_SECTION_IDS, railIsNarrow, type ExtraNavLink, type NavIcon, type NavSectionId } from "./nav";

/** Which nav groups this browser has folded away. Per-browser, like the theme: it is a
 * reading preference, not deployment configuration, and nothing server-side should carry it. */
const COLLAPSED_KEY = "pramen.cms.nav.collapsed";
/** …and whether the whole rail is down to icons. Same reasoning, separate key: folding a
 * group and narrowing the rail are different decisions and a reader makes them separately. */
const RAIL_KEY = "pramen.cms.nav.rail";

/** Whether this browser last left the rail narrowed.
 *
 * `try`/`catch` and no `typeof` guard, matching `readCollapsed` below: referencing an absent
 * `localStorage` throws a ReferenceError the catch already handles, and the catch additionally
 * covers the case a `typeof` check cannot: a browser that HAS the object and throws on access
 * (a private window with site data blocked). One shape for both readers. */
function readRail(): boolean {
  try {
    return localStorage.getItem(RAIL_KEY) === "narrow";
  } catch {
    return false;
  }
}

/** The folded groups, tolerating every shape localStorage can be in (absent, another
 * version's value, hand-edited, a private window that throws on read). A bad value costs an
 * expanded rail, which is the state the reader can always fix.
 *
 * The read is a PARSE against the closed set of section ids, not a cast: it walks
 * `NAV_SECTION_IDS` and keeps the ones the stored array mentions, so the result is section
 * ids by construction and a stale or invented id simply is not in it. */
function readCollapsed(): NavSectionId[] {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? NAV_SECTION_IDS.filter((id) => parsed.includes(id)) : [];
  } catch {
    return [];
  }
}

export function SidebarChrome({
  sections,
  labelled,
  active,
  sectionCrumb,
  crumb,
  me,
  theme,
  onTheme,
  onSettings,
  onSignOut,
  onHome,
  accountItems,
  onGo,
  routeHref,
  homeHref,
  sameTab,
  confirmNavigation,
  children,
}: ChromeProps) {
  const { t } = useI18n();
  // Below `md` the rail collapses to a disclosure under the brand row. A DISCLOSURE, not an
  // overlay drawer: an overlay owes the reader a focus trap, a restore and an Esc handler,
  // and the pieces to do that properly (react-aria's ModalOverlay) are podoba's dependency,
  // not ours, and a hand-rolled one would be a modal that keyboard focus walks straight out of.
  // In the flow it is just a `<nav>` that is there or not.
  const [menuOpen, setMenuOpen] = useState(false);
  // Navigating is what a nav is for, so arriving somewhere closes it. Keyed on what is LIT
  // rather than on each item's handler so an in-page link, the brand button and the back
  // button all close it too.
  useEffect(() => { setMenuOpen(false); }, [active, crumb]);

  // Folded groups, remembered. A deployment where nobody touches Site or System should not
  // have to re-fold them every morning, and the state is small enough to keep as a list of
  // ids: the sections are named, so an id that no longer exists simply matches nothing.
  const [collapsed, setCollapsed] = useState<NavSectionId[]>(() => (typeof localStorage === "undefined" ? [] : readCollapsed()));
  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(collapsed));
    } catch {
      // A private window that refuses writes costs the memory of the fold, nothing else.
    }
  }, [collapsed]);
  const toggleSection = (id: NavSectionId) =>
    setCollapsed((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));

  // The rail, narrowed to its icon column. Remembered like the folds: someone who works in a
  // three-column page editor wants the width back, and wants it back tomorrow too.
  const [railChoice, setRailChoice] = useState(readRail);
  useEffect(() => {
    try {
      localStorage.setItem(RAIL_KEY, railChoice ? "narrow" : "wide");
    } catch {
      /* a private window that refuses writes costs the memory of the choice, nothing else */
    }
  }, [railChoice]);
  // Below `md` the rail is already a disclosure under the wordmark, a width it does not have
  // there. Narrowing is a desktop affordance, and every class that expresses it is `md:`-scoped.
  //
  // Which is why the STORED CHOICE is not the same thing as being narrowed, and JS has to know
  // the difference. The choice is per-browser and persisted, so a rail narrowed on a laptop
  // came back narrowed on a phone, where the `md:` classes do nothing, so the rows kept their
  // labels, but the JS gate below removed every group heading AND the hairline that stands in
  // for one is `md:`-only too. That left one undifferentiated column of a dozen rows, with the
  // toggle that would undo it `hidden md:inline-flex`: no way back from that viewport.
  const railNarrow = railIsNarrow(railChoice, useMediaQuery(MD_BREAKPOINT));

  return (
    // Page-level surface so the whole viewport (not just the rail + cards) flips under
    // `[data-theme="dark"]`, since otherwise the body stays white in dark mode. The rail is a grid
    // COLUMN rather than a fixed overlay, so the content column needs no compensating offset
    // and the document keeps its own scroll (which is what the page editor's full-height
    // grid and every in-page anchor already assume).
    <div className={`min-h-screen bg-surface text-fg md:grid ${railNarrow ? "md:grid-cols-[3.5rem_1fr]" : "md:grid-cols-[15rem_1fr]"}`}>
      {/* The rail's own ground. `border-r` is unconditional and the tone is not, because in
          DARK podoba maps `surface-card` onto `surface`: the hairline is the only separation
          left there, and a border that appeared only in one theme would be a rule with no
          reason a reader could see. */}
      <aside
        aria-label={t("chrome.sidebar")}
        className="border-b border-border bg-surface-card md:sticky md:top-0 md:h-screen md:self-start md:overflow-y-auto md:border-b-0 md:border-r"
      >
        <div className="flex min-h-full flex-col">
          <div className={`flex h-12 shrink-0 items-center gap-1 ${railNarrow ? "md:justify-center md:px-0" : ""} px-2`}>
            {/* The workspace row: the wordmark is the way back to the top of the admin, as it
                is on every other site: a real link whose plain click the router handles, and
                it reads as a row of the rail rather than a masthead above one. */}
            <a
              href={homeHref}
              onClick={routedClick(onHome)}
              aria-label={t("chrome.home", { brand: BRAND.spoken })}
              className={`flex min-w-0 items-center gap-2 rounded-md py-1.5 text-left no-underline outline-none transition-colors hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-ring ${railNarrow ? "md:flex-none md:px-1.5" : "flex-1 px-2"}`}
            >
              {/* The mark. One letter of the deployment's own name, which is the only glyph
                  available for a wordmark a host supplies at runtime. */}
              <span
                aria-hidden="true"
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-fg text-[11px] font-bold leading-none text-fg-inverted"
              >
                {BRAND.name.slice(0, 1).toUpperCase()}
              </span>
              {/* The wordmark itself is what a 56px rail cannot hold; the mark stays, because a
                  narrowed rail still has to say whose admin this is. */}
              <span className={`min-w-0 truncate text-compact font-medium leading-4 text-fg ${railNarrow ? "md:hidden" : ""}`}>{BRAND.name}</span>
              {BRAND.suffix ? <span className={`shrink-0 text-caption text-fg-subtle ${railNarrow ? "md:hidden" : ""}`}>{BRAND.suffix}</span> : null}
            </a>
            <Button
              variant="ghost"
              size="sm"
              aria-label={menuOpen ? t("chrome.hideNav") : t("chrome.showNav")}
              aria-expanded={menuOpen}
              aria-controls="pramen-cms-nav"
              className="shrink-0 rounded-md px-2 py-2 text-fg-muted md:hidden"
              onPress={() => setMenuOpen((open) => !open)}
            >
              <MenuToggleIcon className="h-4 w-4" />
            </Button>
          </div>

          <div id="pramen-cms-nav" className={`${menuOpen ? "flex" : "hidden"} flex-1 flex-col md:flex`}>
            <nav aria-label={t("chrome.primaryNav")} className={`flex flex-col pb-2 ${railNarrow ? "md:px-1.5" : ""} px-2`}>
              {sections.map((section) => {
                // Only a LABELLED group can be folded: the header is the control, so without
                // one there would be no way back, and an unlabelled rail is the
                // single-group case, where there is nothing to fold away from anyway.
                // Narrowed, a group cannot be folded: the heading IS the control, and at 56px
                // there is no room for one. The rows show instead, since hiding them behind a
                // control that is not on screen would strand a section with no way back.
                const foldable = labelled && !railNarrow;
                const open = !foldable || !collapsed.includes(section.id);
                return (
                  // The space between groups lives on the GROUP, not on its heading: a
                  // heading is the first child of its own wrapper, so `first:` there matches
                  // every one of them and the gap silently never appears.
                  <div
                    key={section.id}
                    className={`flex flex-col gap-px pt-4 first:pt-1 ${
                      // A hairline stands in for the heading at 56px: the grouping is still
                      // information, and dropping it would leave one undifferentiated column
                      // of a dozen icons.
                      railNarrow ? "md:mt-2 md:border-t md:border-border md:pt-2 md:first:mt-0 md:first:border-t-0 md:first:pt-1" : ""
                    }`}
                  >
                    {foldable ? (
                      <SectionHeader
                        label={section.label}
                        open={open}
                        controls={`nav-group-${section.id}`}
                        onPress={() => toggleSection(section.id)}
                      />
                    ) : null}
                    {/* `hidden` rather than not rendering: the group keeps its identity
                        across a fold, so `aria-controls` always points at a real element and
                        React does not tear down and rebuild every row on a toggle. */}
                    <div id={`nav-group-${section.id}`} className="flex flex-col gap-px" hidden={!open}>
                      {section.entries.map((entry) =>
                        entry.kind === "route" ? (
                          <NavItem
                            key={entry.key}
                            icon={entry.icon}
                            label={entry.label}
                            href={routeHref(entry)}
                            narrow={railNarrow}
                            active={active === entry.key}
                            onPress={() => onGo(entry)}
                          />
                        ) : (
                          <NavLink
                            key={entry.key}
                            link={entry.link}
                            icon={entry.icon}
                            narrow={railNarrow}
                            sameTab={sameTab(entry.link)}
                            confirm={confirmNavigation}
                          />
                        ),
                      )}
                    </div>
                  </div>
                );
              })}
            </nav>

          </div>
        </div>
      </aside>

      {/* `min-w-0`, because a grid column's default `min-width: auto` lets a wide child (a
          table, a long slug) push the column past its track and squeeze the rail. */}
      <div className="min-w-0">
        {/* The app bar. Everything here belongs to the SESSION rather than to the screen, which
            is why it is not in the screen header, and why it survives a narrowed rail, where
            the sign-out and theme controls used to live and no longer fit. Sticky at the top of
            the content column; `page-header.tsx` pins the screen header directly beneath it,
            both off the one length in `chrome.ts`. No rule under it, and the header below has no
            padding above it: the two read as one block of chrome rather than a bar with a
            panel parked beneath it. `bg-surface` is what keeps content from scrolling
            through; the border was never what did that. */}
        <div className={`sticky top-0 z-30 flex ${APP_BAR_H} items-center gap-2 bg-surface px-[var(--pramen-gutter)]`}>
          <Button
            variant="ghost"
            size="sm"
            aria-label={railNarrow ? t("chrome.expandSidebar") : t("chrome.collapseSidebar")}
            aria-expanded={!railNarrow}
            className="-ml-2 hidden rounded-md px-2 py-1.5 text-fg-muted hover:text-fg md:inline-flex"
            onPress={() => setRailChoice((narrow) => !narrow)}
          >
            <RailToggleIcon className="h-[17px] w-[17px]" />
          </Button>
          {/* The trail. The section is a BUTTON while a detail crumb is showing and plain text
              otherwise: a link to the page you are already on is a link that does nothing,
              and the only thing more annoying than no breadcrumb is one that lies about being
              navigable. */}
          <nav aria-label={t("breadcrumb.label")} className="flex min-w-0 items-center gap-1 text-compact">
            {sectionCrumb ? (
              crumb ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="max-w-[220px] shrink-0 truncate rounded-md px-2 py-1 text-fg-muted hover:text-fg"
                  onPress={() => onGo(sectionCrumb)}
                >
                  {sectionCrumb.label}
                </Button>
              ) : (
                <span className="max-w-[220px] truncate px-2 py-1 text-fg-muted">{sectionCrumb.label}</span>
              )
            ) : null}
            {crumb ? (
              <>
                {/* Only BETWEEN two crumbs. A screen can publish a detail crumb from a route
                    no nav entry matches (a per-content-type deployment's `/pages/:id`), and
                    the separator then led the trail with a stray "›". */}
                {sectionCrumb ? <CrumbSeparatorIcon aria-hidden="true" className="h-3 w-3 shrink-0 text-fg-subtle" /> : null}
                {/* `aria-current="page"` so the trailing crumb is announced as where you are,
                    not as one more thing to visit. */}
                <span aria-current="page" className="min-w-0 truncate px-1 py-1 font-medium text-fg">
                  {crumb}
                </span>
              </>
            ) : null}
          </nav>
          <div className="ml-auto pl-4">
            <AccountMenu me={me} theme={theme} compact={false} items={accountItems} onTheme={onTheme} onSettings={onSettings} onSignOut={onSignOut} />
          </div>
        </div>
        {/* `BELOW_CHROME_PAD` is 0 here: the header meets the bar directly, which is the
            whole reason the bar carries no rule. It is applied anyway so the one element that
            owns the gap is the same element in both chromes. */}
        <div className={BELOW_CHROME_PAD}>{children}</div>
      </div>
    </div>
  );
}

/** The global error banner, rendered by whichever chrome is mounted.
 *
 * A component rather than markup in `_layout.tsx`, because the two chromes put it in
 * different places: under the app bar in the rail's content column, under the rule in the
 * topbar's. Its own inset either way. */
export function ErrorBanner({ error }: { error: string }) {
  return (
    <Card variant="outlined" padding="none" className="mx-[var(--pramen-gutter)] mt-2 border-danger px-4 py-2.5">
      <Text size="small" className="text-danger">
        {error}
      </Text>
    </Card>
  );
}

/** The shared shape of a rail row: a full-width ghost rect, icon then label.
 *
 * Three overrides of podoba's `Button`, all for the same reason: it is an ACTION button and
 * this is a list row. `justify-start`, because a centred label gives a column with no left
 * edge to read down (and sits differently from the host-link rows, which are plain anchors);
 * `rounded-md`, because the pill is a shape you aim at and a rail is a shape you scan; and
 * the tighter padding, which is what puts a dozen destinations on screen without scrolling.
 *
 * `truncate` rather than wrapping: a long collection label is recognisable from its first
 * words, and a row that grows to two lines breaks the rhythm of the column it sits in (the
 * `title` carries the full text for the one reader who needs it). */
const ROW = "flex w-full items-center justify-start gap-2 rounded-md px-2 py-[5px] text-left leading-4";

/** One group's heading, and the control that folds it.
 *
 * The chevron is always drawn, not revealed on hover: this rail is read by people who are
 * not power users of it, and an affordance that only exists once you are already pointing at
 * it is one nobody discovers. It points DOWN when open and RIGHT when folded, which is the
 * one rotation every file tree has agreed on.
 */
function SectionHeader({ label, open, controls, onPress }: { label: string; open: boolean; controls: string; onPress: () => void }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-expanded={open}
      aria-controls={controls}
      className="flex w-full items-center justify-start gap-2 rounded-md px-2 py-1 text-left text-caption font-medium leading-4 text-fg-subtle hover:text-fg-muted"
      onPress={onPress}
    >
      {/* The chevron sits in a box the width of a row's ICON, so the heading's label starts
          on the same x as the labels it heads. A chevron sized to itself pulls the heading
          7px left of its own group, which reads as a stray indent rather than as a level. */}
      <span aria-hidden="true" className="flex h-[15px] w-[15px] shrink-0 items-center justify-center">
        {open ? <GroupOpenIcon className="h-3 w-3" /> : <GroupFoldedIcon className="h-3 w-3" />}
      </span>
      <span className="min-w-0 truncate">{label}</span>
    </Button>
  );
}

/** One route destination in the rail: a real `<a href>` (middle-click and "open in new tab"
 * work) whose PLAIN click goes through `onPress`, i.e. the router and the unsaved-changes
 * guard. Drawn like `NavLink` below, the row a host link already was, with the focus ring
 * the podoba `Button` it replaced had.
 *
 * `aria-current` alongside the tint: the rail is N mutually-exclusive destinations whose
 * only "you are here" cue is a background, which is invisible to a screen reader and
 * marginal for anyone who cannot see it. The active row also takes `font-medium`: podoba
 * has ONE muted-surface token, so hover and active would otherwise be the same pixel, and
 * "where am I" would vanish under the cursor.
 */
function NavItem({ icon, label, href, narrow, active, onPress }: { icon: NavIcon; label: string; href: string; narrow: boolean; active: boolean; onPress: () => void }) {
  return (
    <a
      href={href}
      onClick={routedClick(onPress)}
      // Narrowed, the label is gone from the screen but not from the accessible name: the
      // row is still "Media", not an unnamed link with a picture in it.
      {...(narrow ? { "aria-label": label } : {})}
      className={`${ROW} ${narrow ? "md:justify-center md:px-0" : ""} text-compact no-underline outline-none transition-colors hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-ring ${active ? "bg-surface-muted font-medium text-fg" : "text-fg-muted hover:text-fg"}`}
      {...(active ? { "aria-current": "page" as const } : {})}
    >
      <NavIconSlot icon={icon} />
      {/* The tooltip rides the SPAN: it is the only thing naming a narrowed row on hover, so
          it is not optional there. */}
      <span title={label} className={`min-w-0 truncate ${narrow ? "md:hidden" : ""}`}>{label}</span>
    </a>
  );
}

/** One host-configured link to a companion tool.
 *
 * `rel="noreferrer"` is on BOTH branches. `noopener` is genuinely moot in the same tab (no
 * new browsing context is created, so there is no `window.opener` to sever) but `noreferrer`
 * is not: without it a click from `/__admin/pages/<id>` hands that full url to the
 * destination as `Referer`, and `_self` is honoured for cross-origin destinations.
 *
 * The key pairs href with label, because two entries may legitimately point at the same href
 * and differ only in label or target. Keyed on href alone React reconciles them together
 * and the rendered label can end up on the other one's anchor.
 */
function NavLink({ link, icon, narrow, sameTab, confirm }: { link: ExtraNavLink; icon: NavIcon; narrow: boolean; sameTab: boolean; confirm: () => boolean }) {
  return (
    <a
      href={link.href}
      rel={sameTab ? "noreferrer" : "noopener noreferrer"}
      // Only the same-tab case unloads this document, so only it consults the guard.
      onClick={sameTab ? (e) => { if (!confirm()) e.preventDefault(); } : undefined}
      {...(sameTab ? {} : { target: "_blank" })}
      {...(narrow ? { "aria-label": link.label } : {})}
      className={`${ROW} ${narrow ? "md:justify-center md:px-0" : ""} text-compact text-fg-muted no-underline transition-colors hover:bg-surface-muted hover:text-fg`}
    >
      <NavIconSlot icon={icon} />
      <span title={link.label} className={`min-w-0 truncate ${narrow ? "md:hidden" : ""}`}>{link.label}</span>
    </a>
  );
}
