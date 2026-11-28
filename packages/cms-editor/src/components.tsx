// Presentational + interactive pieces of the editor, shared across route files. The
// route modules under `routes/` are thin adapters: they pull `api`/`me`/`setError` from
// the app context and wire URL params + navigation into these components.

import { Button, CollectionEmptyMessage, Dialog, type DialogSize, DropdownMenu, DropdownMenuItem, DropdownMenuTrigger, Input, SearchField, SectionTabs, Table, type TableColumn, Textarea } from "@podoba/react";
import { useRoute, useRouter, useSearchParams } from "@buzola/router";
import { routedClick } from "./chrome-shared";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { dropInLowerHalf, dropMarked, moveToSlot, useDragAutoScroll } from "./block-drag";
import { Api, ApiError } from "./api";
import { CONTROL, FieldForm, formatWhen, fromLocalInput, slugify, toLocalInput } from "./fields";
import { BELOW_APP_BAR, BELOW_PAGE_TOOLBAR, CONTENT, INSPECTOR_MAX_H, PAGE_TOOLBAR_H, ROW, WRAP } from "./chrome";
import { getI18n, t, useI18n, type TextKey } from "./i18n";
import { rich } from "./i18n/rich";
import { collectionCountForms, collectionNewButton, declaredCreateDescription, declaredNewItem, pageCountForms, pageNewButton } from "./entry-labels";
import { listSummary, LoadFailed, rowLabel, usePagedList, type ListPhase } from "./list-state";
import { useCrumb } from "./breadcrumb";
import { PageHeader } from "./page-header";
import { DetailHeader } from "./detail-header";
import { MediaGrid, MediaLibraryEmpty } from "./media-grid";
import { MediaDetailFrame } from "./media-detail";
import { editorCall, libraryImported, mediaSourceActions, MediaSourceDialog } from "./media-source-ui";
import { mediaSources } from "./media-sources";
import { controlShown } from "./controls";
import { useIntent } from "./intents";
import { pagePreviewHref, sitePreviewUrl } from "./preview";
import type { Config } from "./api";
import type { HomeLanding, MediaSource, MediaTile } from "./slots";
import { useApp, type Me } from "./app-context";
import { isRichTextDoc, richTextToPlainText } from "./rich-text";
import { flattenTerms } from "./furniture";
import type { AccountCapabilities, AssembledPage, AuditEntry, BlockType, CmsCapabilities, CollectionMeta, ContentType, FieldDefinition, FieldValue, FieldValues, Media, MediaKind, MediaSort, Page, RegionDefinition, RenderedBlock, RpcInput, Taxonomy, Term } from "./types";
import { MEDIA_KIND_KEYS, MEDIA_KINDS, MEDIA_SORT_KEYS, MEDIA_SORTS } from "./types";

export type InspectorTab = "settings" | "seo" | "i18n" | "terms" | "audit";
// `workflow` is deliberately NOT here any more. Publishing is what someone opened the editor
// to do, and it was a lowercase ghost button among five that looked like filter chips: you
// had to know the word "workflow" meant "publish". The transitions now live in the toolbar,
// where the state they act on is already shown.
export const INSPECTOR_TABS: InspectorTab[] = ["settings", "seo", "i18n", "terms", "audit"];

/** What each tab is called on screen. A table rather than a CSS `capitalize`, which renders
 * "seo" as "Seo" and "i18n" as "I18n", both wrong, and wrong in the one place a reader is
 * scanning for the word they want. */
export const INSPECTOR_TAB_KEYS = {
  settings: "pageEditor.tab.settings",
  seo: "pageEditor.tab.seo",
  i18n: "pageEditor.tab.i18n",
  terms: "pageEditor.tab.terms",
  audit: "pageEditor.tab.audit",
} as const satisfies Record<InspectorTab, TextKey>;

/** The same labels, in the active language. Getters, so each read translates at the time it
 * is made rather than when this module is first evaluated. */
export const INSPECTOR_TAB_LABELS: Readonly<Record<InspectorTab, string>> = {
  get settings() { return t(INSPECTOR_TAB_KEYS.settings); },
  get seo() { return t(INSPECTOR_TAB_KEYS.seo); },
  get i18n() { return t(INSPECTOR_TAB_KEYS.i18n); },
  get terms() { return t(INSPECTOR_TAB_KEYS.terms); },
  get audit() { return t(INSPECTOR_TAB_KEYS.audit); },
};

/** One workflow transition the page can make from where it is. */
export interface PageAction {
  label: string;
  /** The RPC handler name: `publishPage`, `approve`, … */
  action: string;
}

/**
 * The transitions valid FROM `status`, most-expected first.
 *
 * The head of the list is the toolbar's primary button and the tail goes in its menu, so the
 * ORDER is the contract: a draft's obvious next move is Publish, a page in review is waiting
 * for Approve, and a page that is already live is one someone came back to in order to
 * change it. Showing transitions the server would reject (an "Approve" on a draft) is how a
 * UI teaches someone that its buttons lie; the server still enforces the role gate on every
 * one of these.
 *
 * `published` used to offer Unpublish and nothing else, on the reading that publishing is a
 * one-way status flip and a live page has nowhere left to go. That reading is wrong about
 * what `publishPage` DOES: it bakes the assembled page into a revision and points
 * `currentRevisionId` at it, and that snapshot (not the row the editor has been writing
 * to) is what the public content API serves. So an edit to a live page saves, versions,
 * shows in History, and is invisible on the site, with no button anywhere that would put it
 * there. The only way through was Unpublish followed by Publish, which takes the page OFF
 * the internet to push a typo fix. Re-publishing is idempotent (`doPublish` re-snapshots and
 * writes an audit row), so it is offered first and Unpublish moves to the menu, where a
 * destructive action belongs anyway.
 */
export function pageWorkflowActions(status: string): PageAction[] {
  return [...transitionsFrom(status), ...retireActions(status)];
}

function transitionsFrom(status: string): PageAction[] {
  switch (status) {
    case "review":
      return [
        { label: t("workflow.approve"), action: "approve" },
        { label: t("workflow.reject"), action: "reject" },
        // The solo operator's escape from the two-actor pipeline: the same endpoint the draft
        // path offers, kept reachable so a reviewer is not forced through their own review.
        { label: t("workflow.publishDirectly"), action: "publishPage" },
      ];
    case "published":
      return [
        // "changes", not "Publish": the page is already published, so the bare verb would
        // read as a no-op and leave the button looking like it belongs to some other page.
        { label: t("workflow.publishChanges"), action: "publishPage" },
        { label: t("workflow.unpublish"), action: "unpublishPage" },
      ];
    default: // draft | rejected | archived
      return [
        { label: t("workflow.publish"), action: "publishPage" },
        { label: t("workflow.submitForReview"), action: "submitForReview" },
      ];
  }
}

/**
 * Putting a page away, from any state, always LAST: they are the destructive end of the menu
 * and never the toolbar's primary button. Archive (`archivePage`) takes the page off the site
 * and keeps it as `archived`; an archived page offers only Delete, since Publish already
 * brings it back. Delete (`deletePage`) is the soft delete: the row stays, every list and the
 * site stop showing it. Both ask first (`PageEditor`'s `act`).
 */
function retireActions(status: string): PageAction[] {
  const archive = status === "archived" ? [] : [{ label: t("workflow.archive"), action: "archivePage" }];
  return [...archive, { label: t("workflow.delete"), action: "deletePage" }];
}

/** The tabs a deployment actually shows. ONE definition, used by the tab bar, the panel
 * switch and the route's deep-link fallback, three places that previously each re-derived
 * "is i18n visible?" and could disagree.
 *
 * `terms` follows `siteFurniture` for the same reason `i18n` follows `multilingual`: on a
 * server without the taxonomy handlers the panel could only ever render an error. With them
 * and no vocabularies defined it renders its own empty state, which is the honest answer
 * and points at the screen that fixes it. */
export function visibleTabs(multilingual: boolean, siteFurniture = false): InspectorTab[] {
  return INSPECTOR_TABS.filter((t) => (t === "i18n" ? multilingual : t === "terms" ? siteFurniture : true));
}

/** Collections-only deployments hide the block/page builder entirely. Read in one place so
 * the nav, the landing redirect and the per-type route cannot disagree about it: a deep
 * link to `/types/:slug` used to render the very builder this flag exists to hide. */
export function pagesHidden(): boolean {
  return typeof window !== "undefined" && window.PRAMEN_CMS_EDITOR?.hidePages === true;
}

/**
 * Does this deployment get one tab and one list PER CONTENT TYPE?
 *
 * ONE definition, used by the tab bar, the landing redirect and the page editor's back
 * target, the same reason `visibleTabs` exists. Three places re-deriving the whole nav
 * shape is three places that can disagree about which screen `/` is.
 *
 * - `null` content types mean NOT ANSWERED YET, and answer `false` without committing: the
 *   pooled list is what a single-type deployment keeps, so painting it before the count
 *   arrives is a flash of the exact screen the split exists to retire.
 * - `pagesByType` is the SERVER's declaration that `listPages` understands `contentType`
 *   (see `CmsCapabilities`). Without it the split fails open: N tabs, each showing every
 *   type's pages under a heading naming one.
 */
export function splitsByType(contentTypes: ContentType[] | null, cms: CmsCapabilities, hidePages = pagesHidden()): boolean {
  return !hidePages && cms.pagesByType && contentTypes !== null && contentTypes.length > 1;
}

/**
 * Where `/` lands, as data: the decision `routes/home.tsx` used to make inline, lifted out so a
 * home screen of a deployment's own (`slots.home`) is HANDED it instead of re-deriving it.
 *
 * The rules are unchanged, and each one is here because `/` once landed somewhere wrong:
 *
 * - Collections-only (`hidePages`): `/` would be the page list, which such a deployment does
 *   not have (fetching it errors outright where `cmsSchema` was never spread), so it hands off
 *   to the first collection, or to nothing when there is none.
 * - Split by type: the pooled list has no tab of its own to be reached from, so it lands on the
 *   first type's list. A type with an empty slug is skipped: `/types/` matches no route, and
 *   redirecting into it left `/` permanently blank.
 * - Content types not answered yet: nothing is decided. Rendering the pooled list first paints
 *   (and fetches) the very screen a split exists to retire, a round trip before redirecting.
 */
export function homeLanding(input: { hidePages: boolean; collections: CollectionMeta[]; contentTypes: ContentType[] | null; cms: CmsCapabilities }): HomeLanding {
  const { hidePages, collections, contentTypes, cms } = input;
  if (hidePages) {
    const first = collections[0]?.slug;
    return first ? { kind: "collection", slug: first } : { kind: "none" };
  }
  const firstType = (contentTypes ?? []).find((t) => t.slug !== "")?.slug;
  if (splitsByType(contentTypes, cms, hidePages) && firstType !== undefined) return { kind: "type", slug: firstType };
  if (contentTypes === null) return { kind: "pending" };
  return { kind: "pages" };
}

// --- presentational primitives (podoba tokens; replaces styles.ts classes) ---


/** The library screens' header. See `page-header.tsx`; `Hero` stays as the local name the
 * five call sites below already use. */
const Hero = PageHeader;

// `Cta` used to live here: a 360px-wide mint pill carrying a sentence ("Let's upload
// something") wrapped around the actual button. It is gone, and the header's action is now
// just the button.
//
// The header grew a cover (see `Hero`), and a saturated pill on top of it was a panel inside
// a panel: a second filled surface competing with the artwork for the same corner. The
// sentence went with it because by then it was the third telling of one fact: the title above
// says "Media / None yet", the empty state below says "No media yet. Upload images to…", and
// the button itself says "+ Upload".
//
// It also carried a real bug, visible only on the dark theme. The wrapper was `bg-brand-green`
// (#75e7b8) and podoba maps `brand-primary` (what a default `Button` fills with) onto
// #75e7b8 in dark. Mint on mint: the button had no edge at all, and read as a run of text.
// Sitting directly on `surface-card` it has proper contrast in both themes, which is the
// contrast podoba designed for it.

function Section({ children }: { children: ReactNode }) {
  return <div className="mb-2 mt-[18px] text-sm text-fg-subtle first:mt-0">{children}</div>;
}

/** The status words a pill can show, by status. Anything else (a status this build has not
 * heard of) is shown as the server wrote it. */
const STATUS_KEYS: Readonly<Record<string, TextKey>> = {
  draft: "workflow.status.draft",
  review: "workflow.status.review",
  in_review: "workflow.status.in_review",
  published: "workflow.status.published",
  rejected: "workflow.status.rejected",
  archived: "workflow.status.archived",
  scheduled: "workflow.status.scheduled",
};

/** A workflow status in the active language; `null` stays empty, an unknown one stays raw. */
function statusLabel(status: string | null | undefined): string {
  if (status == null) return "";
  const key = Object.prototype.hasOwnProperty.call(STATUS_KEYS, status) ? STATUS_KEYS[status] : undefined;
  return key ? t(key) : status;
}

function Pill({ status, children }: { status?: string; children: ReactNode }) {
  // Token-only colors (no hardcoded hex) so status pills flip correctly under the
  // podoba dark theme. `fg-on-brand` is the AA-safe ink on the fixed brand surfaces.
  const tone =
    status === "published" || status === "active"
      ? "bg-brand-green text-fg-on-brand border-transparent"
      : status === "in_review" || status === "review"
        ? "bg-accent-yellow text-fg-on-brand border-transparent"
        : status === "rejected" || status === "archived" || status === "inactive"
          ? "border-danger text-danger bg-surface-card"
          : "border-border text-fg-muted bg-surface-card";
  return <span className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-caption font-medium ${tone}`}>{children}</span>;
}

/**
 * A modal, on podoba's `Dialog`.
 *
 * It used to hand-compose `ModalOverlay` + `ModalSurface` + `ModalDialog` with its own
 * max-widths, the raw primitives podoba documents for "edge-to-edge / split modal
 * compositions", which a form dialog is not. What that cost was everything `Dialog` puts
 * around the content: the ✕ (this app's modals could only be left by finding the word
 * "cancel", or by guessing that Esc works), the labelling `<Heading slot="title">`, the
 * `description` block, and the size presets, including `full`, the near-fullscreen canvas.
 *
 * `size` is passed straight through, so picking a modal's weight is one prop rather than a
 * `wide` boolean that meant 680px and nothing else.
 *
 * `closeLabel` is passed even though podoba's default is the same word: a default inside the
 * design system is a string no translation can reach, so every dialog in the editor names its
 * ✕ from the catalog (`common.close`).
 */
function Modal({
  onClose,
  size,
  title,
  description,
  children,
}: {
  onClose: () => void;
  size?: DialogSize;
  title?: ReactNode;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Dialog isOpen isDismissable size={size} title={title} description={description} closeLabel={t("common.close")} onOpenChange={(open) => !open && onClose()}>
      {children}
    </Dialog>
  );
}

function KV({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={`grid grid-cols-[auto_1fr] gap-x-3.5 gap-y-2 text-[13px] text-fg-muted [&>span:nth-child(odd)]:text-fg-subtle ${className ?? ""}`}>{children}</div>;
}

function Card({ children }: { children: ReactNode }) {
  // rounded-lg is the unified podoba card radius (the 1.1rem soft-panel radius was retired).
  return <div className="overflow-auto rounded-lg border border-border bg-surface-card p-6">{children}</div>;
}

function Banner({ ok, children }: { ok?: boolean; children: ReactNode }) {
  // Token-only colors so the banner reads correctly in dark mode too.
  return (
    <div className={`my-2 rounded-lg border px-3.5 py-2.5 text-small ${ok ? "border-brand-green bg-brand-green/20 text-fg" : "border-danger bg-surface-card text-danger"}`}>{children}</div>
  );
}

const Dim = ({ children }: { children: ReactNode }) => <span className="text-fg-subtle">{children}</span>;

/** A one-line neutral panel with an optional way out: the loading / not-found / unknown-slug
 * state every route needs before (or instead of) its real screen. Four routes had it written
 * out verbatim; the copies had already drifted on which of them offered a way back. */
export function Notice({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className={`${CONTENT} flex items-center gap-2 pt-8`}>
      <p className="text-fg-subtle">{children}</p>
      {action}
    </div>
  );
}

// --- pages list --------------------------------------------------------------

/** Page size for the page list. `listPages` caps server-side, so a request without an
 * explicit limit silently truncates, and the header then reports the truncated count as if
 * it were the total, which reads as "that is all there is". Same reason, same answer, as
 * `COLLECTION_PAGE_SIZE` below. */
const PAGE_LIST_SIZE = 50;

/**
 * The status tabs over a page list, each the set of statuses it shows.
 *
 * "Drafts" is every status that is not on the site and not filed away: `draft`, `review` and
 * `rejected`. A tab per status would be five, and a set that left `rejected` out (the easy one
 * to forget) would have a page that shows in no tab but "All". Server-side
 * (`listPages({ status })`, declared as `cms.pagesByStatus`): a tab filtering one loaded page
 * would lose every match past it.
 */
export const PAGE_STATUS_TABS = [
  { key: "all", statuses: null },
  { key: "published", statuses: ["published"] },
  { key: "drafts", statuses: ["draft", "review", "rejected"] },
  { key: "archived", statuses: ["archived"] },
] as const satisfies readonly { key: string; statuses: readonly string[] | null }[];
export type PageStatusTab = (typeof PAGE_STATUS_TABS)[number]["key"];

/** The tab a `?status=` value names; anything else (absent, stale, typed by hand) is "all". */
export function pageStatusTab(value: unknown): PageStatusTab {
  return PAGE_STATUS_TABS.find((x) => x.key === value)?.key ?? "all";
}

/** The `listPages` filter for a tab: `undefined` for "all", so the request is the one every
 * older server understands. */
export function statusFilter(tab: PageStatusTab): string[] | undefined {
  const statuses = PAGE_STATUS_TABS.find((x) => x.key === tab)?.statuses;
  return statuses ? [...statuses] : undefined;
}

/** What a page row's menu offers. Open and Settings for everyone who sees the list (the
 * editor's inspector shows the same panels to them). Duplicate and Archive need an author
 * (`canEdit`) and, for Duplicate, a server that has `duplicatePage` (`cms.pageDuplication`);
 * Archive is pointless on an archived page. */
export function pageRowActionIds(page: Pick<Page, "status">, canEdit: boolean, pageDuplication: boolean): ("open" | "settings" | "duplicate" | "archive")[] {
  return [
    "open",
    "settings",
    ...(canEdit && pageDuplication ? (["duplicate"] as const) : []),
    ...(canEdit && page.status !== "archived" ? (["archive"] as const) : []),
  ];
}

/** The page list, loading its own rows. `type` scopes it to one content type: the fetch asks
 * the SERVER for that type (narrowing a capped list here would drop the tail of every type),
 * the heading is the type's name, and the create modal opens on that type instead of asking
 * again. Omitted ⇒ the pooled list over every type, which is what a single-type deployment
 * should keep seeing, byte for byte, including the wording.
 *
 * It owns the fetching (like `CollectionList`) rather than taking rows as a prop, because
 * the two things that go wrong when a route owns them both go wrong invisibly: rows left
 * standing from the previous type while the heading has already flipped to the new one, and
 * a count that is really the server's cap. */
export function PageList({ api, type, onOpen, onError }: { api: Api; type?: ContentType; onOpen: (p: Page) => void; onError: (s: string) => void }) {
  // From the SERVER (listCmsCapabilities), not a local flag. See `CmsCapabilities`.
  const { cms: { multilingual, pagesByStatus, pageDuplication, canEdit }, cmsReady, contentTypes } = useApp();
  const { t } = useI18n();
  const router = useRouter();
  const { pathname } = useRoute();
  // The tab is in the URL, so a reload and the way back from a page keep it. Ignored on a
  // server that cannot filter by status, where the tabs are not drawn at all.
  // The hook is called on EVERY render: `pagesByStatus` starts false and turns true when the
  // capability call answers, which can be after this list mounted, and a hook that appears
  // mid-life breaks React's hook order.
  const search = useSearchParams<Record<string, string | string[]>>();
  const tab = pagesByStatus ? pageStatusTab(search.status) : "all";
  const setTab = (next: PageStatusTab) => router.navigate(next === "all" ? pathname : `${pathname}?status=${next}`, { replace: true });
  const [duplicating, setDuplicating] = useState<Page | null>(null);
  const [archiving, setArchiving] = useState<Page | null>(null);
  const [settingsFor, setSettingsFor] = useState<Page | null>(null);
  // Whose words the list uses: its own type's, or on the pooled list the ONE type there is.
  // A single-type deployment lists its pages pooled at `/`, and it is exactly the deployment
  // that would otherwise never see the labels it declared.
  const wording = type ?? (contentTypes?.length === 1 ? contentTypes[0] : undefined);
  const [blockTypes, setBlockTypes] = useState<BlockType[]>([]);
  const [creating, setCreating] = useState(false);
  // `?intent=create` (a create menu, a dashboard link) opens New page on arrival, for an
  // author only: a reviewer's create would 403 after filling the form in.
  // "pending" until the capability probe answers: `canEdit` defaults to true (fail open), and a
  // reviewer's cold load must not open the dialog on that default.
  useIntent(["create"], () => setCreating(true), cmsReady ? canEdit : "pending");
  const contentType = type?.slug;

  // A new `contentType` is a new query, so the list resets (rows cleared, not kept): buzola
  // renders the same component instance across a params-only change (`/types/a` →
  // `/types/b`), and keeping the rows would leave the previous type's pages under the new
  // type's heading until the fetch lands, and permanently if it fails.
  const fetchPage = useCallback(
    (offset: number, limit: number) => api.listPages({ contentType, status: statusFilter(tab), limit, offset }),
    [api, contentType, tab],
  );
  const list = usePagedList(fetchPage, PAGE_LIST_SIZE, onError);
  const pages = list.rows;

  // Only for the empty state's hint, and it is a GLOBAL list, keyed on `api` alone so
  // switching type tabs doesn't refetch it.
  useEffect(() => {
    api.listBlockTypes().then(setBlockTypes).catch((e) => onError(errMsg(e)));
  }, [api, onError]);

  // "pages", not "entries": these are pages of a content type, and a single-type deployment
  // must read exactly as it did before types had tabs. `type.name` is a label a host writes
  // (often plural, it labels the tab), so it heads the screen and is never bent into a noun
  // phrase: "+ New Articles" is what guessing at grammar produces.
  const count = listSummary(list.phase, pages.length, { empty: t("common.noneYet"), forms: pageCountForms(wording) }, list.hasMore);
  // No client-side sorting: the rows are one server page of a longer list, and sorting what
  // happens to be loaded would present a partial order as the whole one.
  // The title is a real link (middle-click, "open in new tab"), and the way to open a page.
  const pageHref = (p: Page) => router.buildPagePath("page", { pageId: p.id });
  // One row menu for both ways in: the "⋯" trigger and the context menu (right-click, long
  // press, Shift+F10).
  const rowMenu = (p: Page): { id: string; label: string; destructive?: boolean; onSelect: () => void }[] =>
    pageRowActionIds(p, canEdit, pageDuplication).map((id) => ({
      id,
      label: t(`pages.action.${id}`),
      ...(id === "archive" ? { destructive: true } : {}),
      onSelect: () => (id === "open" ? onOpen(p) : id === "settings" ? setSettingsFor(p) : id === "duplicate" ? setDuplicating(p) : setArchiving(p)),
    }));
  const pageColumns: TableColumn<Page>[] = [
    {
      key: "title",
      header: t("table.title"),
      render: (p) => (
        <a href={pageHref(p)} onClick={routedClick(() => onOpen(p))} className="rounded-sm font-medium text-fg no-underline outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
          {p.title || <Dim>{t("common.untitled")}</Dim>}
        </a>
      ),
    },
    // `text-fg-muted`, not `-subtle`: the slug is what tells two same-titled pages apart, and
    // the subtle ink failed contrast on the card ground.
    { key: "slug", header: t("table.slug"), render: (p) => <span className="text-fg-muted">/{p.slug}</span> },
    ...(multilingual ? [{ key: "locale", header: t("table.language"), render: (p: Page) => <span className="text-fg-subtle">{p.locale}</span> }] : []),
    { key: "status", header: t("table.status"), render: (p) => <Pill status={p.status}>{statusLabel(p.status)}</Pill> },
    {
      key: "actions",
      header: <span className="sr-only">{t("pages.rowActions")}</span>,
      render: (p) => (
        <DropdownMenuTrigger>
          <Button variant="ghost" size="sm" aria-label={t("pages.rowActionsFor", { title: p.title || t("common.untitled") })} className="px-2">⋯</Button>
          <DropdownMenu aria-label={t("pages.rowActions")} onAction={(key) => rowMenu(p).find((x) => x.id === key)?.onSelect()}>
            {rowMenu(p).map((x) => (
              <DropdownMenuItem key={x.id} id={x.id} {...(x.destructive ? { className: "text-danger" } : {})}>{x.label}</DropdownMenuItem>
            ))}
          </DropdownMenu>
        </DropdownMenuTrigger>
      ),
    },
  ];
  return (
    <>
      <Hero lead={type?.name ?? t("pages.lead")} em={count}>
        <Button className="shrink-0" onPress={() => setCreating(true)}>{pageNewButton(wording)}</Button>
      </Hero>
      <div className={WRAP}>
        {pagesByStatus ? (
          <SectionTabs
            className="mb-6"
            active={tab}
            onChange={(key) => setTab(pageStatusTab(key))}
            tabs={PAGE_STATUS_TABS.map((x) => ({ key: x.key, label: t(`pages.tab.${x.key}`) }))}
          />
        ) : null}
        <div className="flex flex-col gap-2">
          {pages.length > 0 ? (
            <Table
              columns={pageColumns}
              data={pages}
              getRowKey={(p) => p.id}
              getRowProps={(p) => ({ "aria-label": rowLabel(p.title || t("common.untitled"), `/${p.slug}`, multilingual ? p.locale : null, statusLabel(p.status)) })}
              // No `onRowClick`: the row is not a button. The title link opens the page (and
              // middle-clicks), the "⋯" trigger in the last column opens the row menu, and
              // the same menu is on right-click, long press and Shift+F10. A link inside a
              // row-button would be a nested control and a second Tab stop doing the same thing.
              rowActionsLabel={t("pages.rowActions")}
              rowActions={(p) => [
                { id: "page", items: rowMenu(p).filter((x) => !x.destructive) },
                ...(rowMenu(p).some((x) => x.destructive) ? [{ id: "retire", items: rowMenu(p).filter((x) => x.destructive) }] : []),
              ]}
              aria-label={type?.name ?? t("pages.lead")}
            />
          ) : null}
          {list.phase === "ready" && pages.length === 0 ? (
            tab !== "all" ? (
              // A claim about the FILTER, not the list: the way out is another tab.
              <CollectionEmptyMessage message={t("pages.emptyFiltered")} nextStep={<button type="button" className="underline" onClick={() => setTab("all")}>{t("pages.showAll")}</button>} />
            ) : (
              <p className="text-fg-subtle">{blockTypes.length === 0 ? t("pages.emptyNoTypes") : t("pages.empty")}</p>
            )
          ) : null}
          {list.phase === "failed" ? <LoadFailed onRetry={list.reload} /> : null}
        </div>
        {list.hasMore ? (
          <div className="mt-4 flex justify-center">
            <Button variant="ghost" onPress={list.loadMore} isDisabled={list.loading}>{list.loading ? t("common.loading") : t("common.loadMore")}</Button>
          </div>
        ) : null}
      </div>
      {creating ? <CreatePage api={api} type={type} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); list.reload(); }} /> : null}
      {duplicating ? (
        <DuplicatePage
          api={api}
          source={duplicating}
          onClose={() => setDuplicating(null)}
          onCreated={(copy) => { setDuplicating(null); list.reload(); onOpen(copy); }}
        />
      ) : null}
      {settingsFor ? (
        <PageSettingsDialog
          api={api}
          pageId={settingsFor.id}
          // Reloaded on EVERY close: any panel may have changed what the list shows (a title,
          // a slug, a new translation), and one reload is cheaper than tracking which did.
          onClose={() => { setSettingsFor(null); list.reload(); }}
        />
      ) : null}
      {archiving ? (
        <ArchivePage
          api={api}
          page={archiving}
          onClose={() => setArchiving(null)}
          onArchived={() => { setArchiving(null); list.reload(); }}
        />
      ) : null}
    </>
  );
}

/** Duplicate a page (`duplicatePage`): the copy is a draft, shared blocks stay shared, and the
 * server checks the slug. Title and slug start from the source so the common case is Enter.
 * The error stays IN the dialog, next to the fields it is usually about (a taken slug). */
function DuplicatePage({ api, source, onClose, onCreated }: { api: Api; source: Page; onClose: () => void; onCreated: (copy: Page) => void }) {
  const { t } = useI18n();
  const [title, setTitle] = useState(`${source.title}${t("pages.duplicate.titleSuffix")}`);
  // From the source's slug, or from the suggested title when the source has none (a bare
  // `-copy` would be a slug nobody meant).
  const [slug, setSlug] = useState(() => (source.slug ? `${source.slug}-${t("pages.duplicate.slugSuffix")}` : slugify(`${source.title}${t("pages.duplicate.titleSuffix")}`)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    if (busy || !title.trim() || !slug.trim()) return;
    setBusy(true);
    setError("");
    try {
      onCreated(await api.call<Page>("duplicatePage", { pageId: source.id, title: title.trim(), slug: slug.trim() }));
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };
  return (
    <Modal onClose={onClose} title={t("pages.duplicate.title")} description={t("pages.duplicate.description")}>
      <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Input label={t("createPage.titleLabel")} value={title} onChange={setTitle} isRequired isDisabled={busy} />
        <Input label={t("createPage.slugLabel")} value={slug} onChange={setSlug} isRequired isDisabled={busy} />
        {error ? <p role="alert" className="text-small text-danger">{error}</p> : null}
        <div className="mt-2 flex justify-end gap-2">
          <Button variant="ghost" onPress={onClose} isDisabled={busy}>{t("common.cancel")}</Button>
          <Button type="submit" isDisabled={busy || !title.trim() || !slug.trim()}>{t("pages.duplicate.submit")}</Button>
        </div>
      </form>
    </Modal>
  );
}

/** Archive a page from the list (`archivePage`): off the site, filed as archived, reversible
 * by publishing again. A dialog rather than `window.confirm`, so the outcome is said in words. */
function ArchivePage({ api, page, onClose, onArchived }: { api: Api; page: Page; onClose: () => void; onArchived: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await api.call("archivePage", { pageId: page.id });
      onArchived();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };
  return (
    <Modal onClose={onClose} title={t("pages.archive.title", { title: page.title || t("common.untitled") })} description={t("pages.archive.description")}>
      {error ? <p role="alert" className="text-small text-danger">{error}</p> : null}
      <div className="mt-2 flex justify-end gap-2">
        <Button variant="ghost" onPress={onClose} isDisabled={busy}>{t("common.cancel")}</Button>
        <Button variant="destructive" onPress={submit} isDisabled={busy}>{t("pages.archive.submit")}</Button>
      </div>
    </Modal>
  );
}

function CreatePage({ api, type, onClose, onCreated }: {
  api: Api;
  type?: ContentType;
  onClose: () => void;
  onCreated: () => void;
}) {
  // The app context already holds this list: a second fetch per modal open is a second
  // cache of one list in one tree, with its own error policy.
  const { contentTypes } = useApp();
  const { t } = useI18n();
  const cts = contentTypes ?? [];
  const [typeId, setTypeId] = useState(type?.id ?? "");
  const [title, setTitle] = useState("");
  const [slug, setSlug] = useState("");
  // In flight. "Create" stayed pressable while `createPage` was running, so a double click
  // (or an impatient second one on a slow network) filed the same page twice.
  const [busy, setBusy] = useState(false);
  // Re-sync, not seed-once. On a type-scoped list the type is decided by the screen you are
  // on, and that screen can change UNDER an open modal: history navigation isn't blocked by
  // the overlay the way a topbar click is, and buzola keeps this component instance across
  // it. Seeded once, the modal kept filing the new screen's page under the old screen's type,
  // with the picker hidden so nothing on screen said so and `createPage` trusting the id.
  useEffect(() => {
    if (type) { setTypeId(type.id); return; }
    const list = contentTypes ?? [];
    setTypeId((cur) => (cur && list.some((c) => c.id === cur) ? cur : list[0]?.id ?? ""));
  }, [type, contentTypes]);
  // The error belongs to this form (a taken slug, usually), so it stays in the dialog beside
  // the fields instead of going to the page banner behind the overlay.
  const [error, setError] = useState("");
  const create = async () => {
    // Enter and the button both land here; a second one while the first is in flight would
    // file the page twice.
    if (busy || !typeId || !title.trim()) return;
    setBusy(true);
    setError("");
    try {
      await api.call("createPage", { typeId, title: title.trim(), slug: slug.trim() || slugify(title) });
      onCreated();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    // `full`: creating a page is the one thing this screen exists to start, and the header's
    // action should open a room rather than a panel. The form is centred and capped inside it.
    // A canvas is what the takeover is for, not a reason to stretch two inputs across it.
    //
    // Name the type when the picker is hidden. Otherwise the whole modal says "page" and
    // nothing on it says WHICH type the page is being filed under: on a per-type list that is
    // the one fact the screen is supposed to be carrying.
    <Modal
      onClose={onClose}
      size="full"
      // A type that declared its own `newItem` ("Nový článek") is named by it, plainly;
      // otherwise the catalog's sentence, with its dimmed words marked up in the message.
      title={
        declaredNewItem(type ?? cts.find((c) => c.id === typeId) ?? (cts.length === 1 ? cts[0] : undefined)) ??
        rich(type ? t("createPage.titleInType", { type: type.name }) : t("createPage.title"), { dim: (s) => <Dim>{s}</Dim> })
      }
      // The type's own sentence about what this entry is for, when it declared one.
      description={declaredCreateDescription(type ?? cts.find((c) => c.id === typeId) ?? (cts.length === 1 ? cts[0] : undefined))}
    >
      {/* `m-auto`, not `mx-auto`: `size="full"` makes the dialog body a flex column, so auto
          margins on both axes centre the form IN the canvas. Pinned to the top it read as a
          small form that had lost its modal. */}
      {/* `noValidate`: the server validates (and says why in the editor's language); see InviteUser. */}
      <form noValidate className="m-auto flex w-full max-w-[560px] flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <div className={`w-full flex-col gap-2 ${type ? "hidden" : "flex"}`}>
          <span className="text-sm font-medium text-fg">{t("createPage.contentType")}</span>
          {/* Visible cards, not a dropdown: the type is an easy-to-miss choice, and picking the
              wrong one puts the entry under a different route. Cards make the selection deliberate. */}
          <div className="flex flex-wrap gap-2">
            {cts.map((c) => (
              // `aria-pressed`: which card is chosen was said by its border colour alone, which
              // a screen reader does not announce. The ring is for the keyboard, which could
              // reach the cards but not see which one it was on.
              <button
                key={c.id}
                type="button"
                aria-pressed={typeId === c.id}
                onClick={() => setTypeId(c.id)}
                className={`rounded-lg border px-4 py-2.5 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                  typeId === c.id
                    ? "border-brand-green bg-surface-muted text-fg"
                    : "border-border bg-surface-card text-fg-muted hover:border-fg-subtle hover:text-fg"
                }`}
              >
                {c.name}
              </button>
            ))}
          </div>
        </div>
        {/* Read-only, not disabled, while sending: a disabled control cannot hold focus, so the
            field Enter was pressed in would drop focus to <body>, and after an error the reader
            would no longer be at the field to correct. The `busy` guard stops a second submit. */}
        <Input label={t("createPage.titleLabel")} autoFocus isRequired validationBehavior="aria" isReadOnly={busy} value={title} onChange={setTitle} />
        <Input label={t("createPage.slugLabel")} isReadOnly={busy} value={slug} onChange={setSlug} placeholder={slugify(title)} />
        {error ? <p role="alert" className="text-small text-danger">{error}</p> : null}
        <div className="mt-2 flex justify-end gap-2">
          {/* Left enabled: ✕, Esc and an outside click close the dialog anyway, so closing while
              it sends is the reader's choice, and the result then lands in the list's reload. */}
          <Button variant="ghost" onPress={onClose}>{t("createPage.cancel")}</Button>
          {/* `isPending`, not disabled, for the same focus reason; it also announces the wait. */}
          <Button type="submit" isPending={busy} isDisabled={!typeId || !title.trim()}>{t("common.create")}</Button>
        </div>
      </form>
    </Modal>
  );
}

// --- collections -------------------------------------------------------------
//
// Generic list + edit views over a host-app entity registered as a collection. Both are
// driven entirely by the CollectionMeta fetched from `listCollections`: one editor, N
// collections, zero per-collection code. Rows are addressed by `def.idField` (the entity's
// PK column, defaults "id"); the server resolves the real PK from the value.

/** Render a list-cell value as a short string (objects/arrays are summarized, not dumped).
 * A `richtext` column is a document tree, so flatten it to words rather than showing "-". */
function cellText(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "boolean") return v ? t("collection.yes") : t("collection.no");
  if (Array.isArray(v)) return getI18n().tp("collection.items", v.length);
  if (isRichTextDoc(v)) {
    const text = richTextToPlainText(v).replace(/\s+/g, " ").trim();
    return text.length > 80 ? text.slice(0, 80) + "…" : text;
  }
  if (typeof v === "object") return "–";
  return String(v);
}

/** Page size for collection lists. collectionList defaults to 100 server-side, so a
 * request without an explicit limit silently truncates, and the header then reports the
 * truncated count as if it were the total, which reads as "that is all there is". */
const COLLECTION_PAGE_SIZE = 50;

export function CollectionList({ api, def, onOpen, onNew, onError }: { api: Api; def: CollectionMeta; onOpen: (id: string) => void; onNew: () => void; onError: (s: string) => void }) {
  const fetchPage = useCallback(
    (offset: number, limit: number) => api.call<FieldValues[]>("collectionList", { collection: def.slug, limit, offset }),
    [api, def.slug],
  );
  const list = usePagedList(fetchPage, COLLECTION_PAGE_SIZE, onError);
  const rows = list.rows;

  const { t } = useI18n();
  const labelOf = (col: string) => def.fields.find((f) => f.name === col)?.label ?? col;
  const count = listSummary(list.phase, rows.length, { empty: t("common.noneYet"), forms: collectionCountForms(def) }, list.hasMore);
  const idOf = (row: FieldValues) => String(row[def.idField] ?? "");
  const [first = def.titleField, ...rest] = def.list;
  const titleOf = (row: FieldValues) => cellText(row[first]);
  // Unsorted for the same reason as the page list: the rows are one server page.
  const columns: TableColumn<FieldValues>[] = [
    { key: first, header: labelOf(first), render: (row) => <span className="font-medium">{titleOf(row) || <Dim>{t("common.untitled")}</Dim>}</span> },
    ...rest.map((col): TableColumn<FieldValues> => ({ key: col, header: labelOf(col), render: (row) => <span className="text-fg-subtle">{cellText(row[col])}</span> })),
  ];
  return (
    <>
      <Hero lead={def.pluralLabel} em={count}>
        <Button className="shrink-0" onPress={onNew}>{collectionNewButton(def)}</Button>
      </Hero>
      <div className={WRAP}>
        <div className="flex flex-col gap-2">
          {rows.length > 0 ? (
            <Table
              columns={columns}
              data={rows}
              getRowKey={idOf}
              getRowProps={(row) => ({ "aria-label": rowLabel(titleOf(row) || t("common.untitled"), ...rest.map((col) => cellText(row[col]))) })}
              onRowClick={(row) => onOpen(idOf(row))}
              aria-label={def.pluralLabel}
            />
          ) : null}
          {list.phase === "ready" && rows.length === 0 ? <p className="text-fg-subtle">{t("collection.empty", { pluralLabel: def.pluralLabel.toLowerCase() })}</p> : null}
          {list.phase === "failed" ? <LoadFailed onRetry={list.reload} /> : null}
          {list.loading ? <p className="text-fg-subtle">{t("common.loading")}</p> : null}
        </div>
        {list.hasMore && !list.loading ? (
          <div className="mt-3.5 text-center">
            <Button variant="secondary" size="sm" onPress={list.loadMore}>{t("common.loadMore")}</Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

/** The workflow surface for a collection row: the UI half of the server's `supports`.
 *
 * Without this the feature is unreachable from the editor: `collectionCreate` always seeds
 * `status: "draft"` and `collectionUpdate` strips `status` from the values bag (it is a
 * MANAGED column, deliberately not in the write whitelist), so a row authored here could
 * never be made public. Publishing has to be its own gated call, and this is where it is
 * made. Every control is driven by `def.supports`, so a plain CRUD collection renders
 * nothing at all.
 *
 * The row's managed columns come back on `collectionGet`/the write echoes, so the panel
 * reads its state from the same `values` bag the form holds. */
function CollectionWorkflow({
  api,
  def,
  id,
  values,
  onChanged,
  onError,
}: {
  api: Api;
  def: CollectionMeta;
  id: string;
  values: FieldValues;
  onChanged: (row: FieldValues) => void;
  onError: (s: string) => void;
}) {
  const { t } = useI18n();
  const supports = def.supports ?? [];
  const [busy, setBusy] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [publishAt, setPublishAt] = useState("");
  const [takedownAt, setTakedownAt] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const [revisions, setRevisions] = useState<Array<{ id: string; revision: number; note: string | null; actor: string | null; createdAt: string }> | null>(null);

  const status = typeof values.status === "string" ? values.status : "draft";
  const published = status === "published";
  const str = (k: string) => (typeof values[k] === "string" && values[k] !== "" ? (values[k] as string) : null);
  const scheduledAt = str("scheduledAt");
  const unpublishAt = str("unpublishAt");
  const publishedAt = str("publishedAt");

  if (supports.length === 0) return null;

  const act = async (name: string, input: Record<string, unknown> = {}) => {
    setBusy(true);
    try {
      const row = await api.call<FieldValues>(name, { collection: def.slug, id, ...input });
      // The publish/unpublish handlers echo the persisted row; `collectionSchedule` returns
      // `{ ok, scheduledAt, … }`, so re-read rather than merging a non-row shape in.
      if (row && typeof row === "object" && def.idField in row) onChanged(row);
      else {
        const fresh = await api.call<FieldValues | null>("collectionGet", { collection: def.slug, id });
        if (fresh) onChanged(fresh);
      }
      return true;
    } catch (e) {
      onError(errMsg(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveSchedule = async () => {
    const at = publishAt ? fromLocalInput(publishAt) : null;
    if (!at) return onError(t("workflow.pickDate"));
    const down = takedownAt ? fromLocalInput(takedownAt) : null;
    if (takedownAt && !down) return onError(t("workflow.invalidTakedown"));
    // `unpublishAt` is PATCH semantics server-side: omitted leaves an existing takedown
    // standing, `null` cancels it. Send it explicitly whenever the scheduler is open, so
    // what the editor sees in the two inputs is exactly what is stored.
    const ok = await act("collectionSchedule", { publishAt: Date.parse(at), unpublishAt: down ? Date.parse(down) : null });
    if (ok) setScheduling(false);
  };

  const openScheduler = () => {
    setPublishAt(toLocalInput(scheduledAt ?? publishedAt ?? new Date().toISOString()));
    setTakedownAt(unpublishAt ? toLocalInput(unpublishAt) : "");
    setScheduling((v) => !v);
  };

  const mintPreview = async () => {
    setBusy(true);
    try {
      const r = await api.call<{ url: string }>("signCollectionPreview", { collection: def.slug, id });
      const url = api.resolve(r.url);
      setPreview(url);
      // Best-effort: the clipboard needs a secure context and a permission, and the link is
      // rendered either way.
      await navigator.clipboard?.writeText(url).catch(() => {});
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const loadRevisions = async () => {
    if (revisions) return setRevisions(null); // toggle closed
    try {
      setRevisions(await api.call<NonNullable<typeof revisions>>("collectionListRevisions", { collection: def.slug, id }));
    } catch (e) {
      onError(errMsg(e));
    }
  };

  const restore = async (revisionId: string) => {
    if (!confirm(t("revisions.restoreConfirm"))) return;
    if (await act("collectionRestoreRevision", { revisionId })) setRevisions(null);
  };

  return (
    <div className="flex flex-col gap-3 rounded-[14px] border border-border bg-surface-card px-[18px] py-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-fg-subtle">{t("workflow.status")}</span>
        <Pill status={status}>{statusLabel(status)}</Pill>
        {publishedAt && published ? <span className="text-fg-subtle">{t("workflow.since", { when: formatWhen(publishedAt) })}</span> : null}
        {scheduledAt ? <span className="text-accent-strong">{t("workflow.publishes", { when: formatWhen(scheduledAt) })}</span> : null}
        {unpublishAt ? <span className="text-danger">{t("workflow.comesDown", { when: formatWhen(unpublishAt) })}</span> : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {supports.includes("drafts") && !published ? (
          <Button size="sm" isDisabled={busy} onPress={() => void act("collectionPublish")}>{t("workflow.publishNow")}</Button>
        ) : null}
        {supports.includes("drafts") && published ? (
          <Button variant="secondary" size="sm" isDisabled={busy} onPress={() => void act("collectionUnpublish")}>{t("workflow.unpublish")}</Button>
        ) : null}
        {supports.includes("scheduling") ? (
          <Button variant="secondary" size="sm" isDisabled={busy} onPress={openScheduler}>{scheduledAt ? t("workflow.changeSchedule") : t("workflow.schedule")}</Button>
        ) : null}
        {supports.includes("preview") ? (
          <Button variant="ghost" size="sm" isDisabled={busy} onPress={() => void mintPreview()}>{t("workflow.previewLink")}</Button>
        ) : null}
        {supports.includes("revisions") ? (
          <Button variant="ghost" size="sm" isDisabled={busy} onPress={() => void loadRevisions()}>{revisions ? t("workflow.hideHistory") : t("workflow.history")}</Button>
        ) : null}
      </div>
      {scheduling ? (
        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium text-fg">{t("workflow.publishAt")}</span>
            <input className={CONTROL} type="datetime-local" value={publishAt} onChange={(e) => setPublishAt(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium text-fg">{t("workflow.takeDownAt")}</span>
            <input className={CONTROL} type="datetime-local" value={takedownAt} onChange={(e) => setTakedownAt(e.target.value)} />
          </label>
          <p className="text-fg-subtle">{t("workflow.scheduleHelp")}</p>
          <div className="flex gap-2">
            <Button size="sm" isDisabled={busy} onPress={() => void saveSchedule()}>{t("workflow.saveSchedule")}</Button>
            <Button variant="ghost" size="sm" onPress={() => setScheduling(false)}>{t("common.cancel")}</Button>
          </div>
        </div>
      ) : null}
      {preview ? (
        <div className="border-t border-border pt-3 text-sm">
          <span className="text-fg-subtle">{t("workflow.previewCopied")}</span>
          <a className="break-all underline" href={preview} target="_blank" rel="noreferrer">{preview}</a>
        </div>
      ) : null}
      {revisions ? (
        <div className="flex flex-col gap-2 border-t border-border pt-3">
          {revisions.map((r) => (
            <div className={`${ROW} text-xs`} key={r.id}>
              <span className="rounded-full bg-surface-muted px-2 py-0.5 font-mono text-xs text-fg-muted">#{r.revision}</span>
              <span className="flex-1 truncate text-fg-subtle">{r.note ?? t("revisions.edit")} · {r.actor ?? t("revisions.system")} · {formatWhen(r.createdAt)}</span>
              <Button variant="ghost" size="sm" isDisabled={busy} onPress={() => void restore(r.id)}>{t("revisions.restore")}</Button>
            </div>
          ))}
          {revisions.length === 0 ? <p className="text-fg-subtle">{t("revisions.empty")}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

export function CollectionEditor({ api, def, id, onSaved, onDeleted, onBack, backHref, onError }: { api: Api; def: CollectionMeta; id: string | null; onSaved: () => void; onDeleted: () => void; onBack: () => void; backHref: string; onError: (s: string) => void }) {
  const { t } = useI18n();
  const isNew = id === null;
  const [values, setValues] = useState<FieldValues>({});
  const [loading, setLoading] = useState(!isNew);
  const [missing, setMissing] = useState(false);
  // The app bar's trailing crumb. A new row is named before it exists, from the collection's
  // own singular label; an existing one takes its title field, and `undefined` while that is
  // still loading leaves the bar showing the section rather than a "Loading…" that then
  // changes under the reader's eye.
  // Through `cellText`, the same function the LIST renders this very column with, so the
  // crumb and the row a reader clicked to get here say the same thing, rather than two
  // renderings of one `FieldValue` that can disagree about a rich-text or array cell.
  const title = cellText(values[def.titleField]);
  // A collection that declared its own `newItem` ("Nová přednáška") is named by it; the
  // catalog's fallback is neutral in a language whose "New" has to agree with the noun.
  const newTitle = declaredNewItem(def) ?? t("collectionItem.new", { label: def.label.toLowerCase() });
  useCrumb(isNew ? newTitle : title || undefined);
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState(false);

  useEffect(() => {
    if (isNew) { setValues({}); return; }
    let live = true;
    setLoading(true);
    setMissing(false);
    api.call<FieldValues | null>("collectionGet", { collection: def.slug, id })
      .then((row) => { if (!live) return; if (row) setValues(row); else setMissing(true); })
      .catch((e) => onError(errMsg(e)))
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [api, def.slug, id, isNew, onError]);

  const save = async () => {
    setBusy(true);
    try {
      if (isNew) {
        // Creating: a new record has no route yet, so return to the list so the caller lands
        // somewhere stable (the new row is now in it).
        await api.call("collectionCreate", { collection: def.slug, values });
        onSaved();
      } else {
        // Editing: stay on the form. Reflect the persisted row the update echoes back (server
        // defaults / normalization applied) and flash a confirmation instead of navigating.
        const updated = await api.call<FieldValues>("collectionUpdate", { collection: def.slug, id, values });
        if (updated) setValues(updated);
        setOk(true);
        setTimeout(() => setOk(false), 1200);
      }
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  const del = async () => {
    if (isNew || !confirm(t("collectionItem.deleteConfirm", { label: def.label.toLowerCase() }))) return;
    setBusy(true);
    try {
      await api.call("collectionDelete", { collection: def.slug, id });
      onDeleted();
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={WRAP}>
      <DetailHeader title={isNew ? newTitle : t("collectionItem.edit", { label: def.label.toLowerCase() })} parent={def.pluralLabel} href={backHref} onBack={onBack} />
      {missing ? (
        <p className="text-fg-subtle">{t("collectionItem.notFound")}</p>
      ) : loading ? (
        <p className="text-fg-subtle">{t("common.loading")}</p>
      ) : (
        <div className="flex max-w-[720px] flex-col gap-4">
          {ok ? <Banner ok>{t("collectionItem.saved")}</Banner> : null}
          {/* Publishing is a separate, separately-gated call: `status` is a managed column
              the ordinary save cannot touch, so the workflow controls live outside the
              form. Only on an existing row: there is nothing to publish until it exists. */}
          {!isNew && id ? (
            <CollectionWorkflow api={api} def={def} id={id} values={values} onChanged={setValues} onError={onError} />
          ) : null}
          <FieldForm schema={def.fields} value={values} onChange={setValues} api={api} />
          <div className="mt-2 flex items-center gap-2">
            <Button onPress={save} isDisabled={busy}>{busy ? t("common.saving") : isNew ? t("common.create") : t("common.save")}</Button>
            {!isNew ? <Button variant="ghost" className="text-danger" onPress={del} isDisabled={busy}>{t("common.delete")}</Button> : null}
          </div>
        </div>
      )}
    </div>
  );
}

// --- page editor -------------------------------------------------------------

/**
 * The page editor's toolbar: what state the page is in, and the three things you came to do.
 *
 * WHERE you are (the way back and the page's title) moved out of it, into the `DetailHeader`
 * above it that every other detail screen already opens with. The toolbar had its own copy of
 * that pattern, so a deployment that brought its own detail header had to rewrite the toolbar
 * too (hide its back button and title) or show both. One header per screen now, and the
 * toolbar is only the page's state and its actions; the title stays reachable once the header
 * has scrolled away through the crumb the editor publishes to the chrome.
 *
 * It exists because none of that was anywhere. The editor opened onto three columns of panels
 * with no header; the status appeared twice (a rail card and an inspector row) and the actions
 * that change it were behind a tab labelled "workflow", rendered as a lowercase ghost button
 * among five that read as filter chips. Publishing, the point of the screen, required
 * knowing that word.
 *
 * Sticky, because a long page scrolls away from it and the save state has to stay visible.
 */
function PageToolbar({ page, dirtyCount, onAct, busy }: {
  page: Page;
  dirtyCount: number;
  onAct: (action: string) => void;
  busy: boolean;
}) {
  const [preview, setPreview] = useState<string | null>(null);
  const [minting, setMinting] = useState(false);
  const { api, setError } = useApp();
  const i18n = useI18n();
  const { t } = i18n;
  const actions = pageWorkflowActions(String(page.status));
  const [primary, ...rest] = actions;

  /**
   * Mint a preview link, open it, and leave it on screen to be copied.
   *
   * The tab is opened SYNCHRONOUSLY, before the round trip, and pointed at the link
   * afterwards. `window.open` called after an `await` has lost the user gesture that
   * authorised it and is blocked by every browser's popup blocker, which is exactly why this
   * used to only reveal a link and make you click it a second time.
   *
   * The link is still shown, and still copied: "look at my draft" and "send this to someone
   * for comment" are both what the button is for, and only one of them ends in the new tab.
   */
  const mintPreview = async () => {
    setMinting(true);
    // `null` when the browser blocked it: the revealed link below is then the whole answer,
    // which is the state this had before and is still a working one.
    //
    // No `noopener` FEATURE, deliberately: passing it makes `window.open` return null by
    // spec, and the handle is the entire point here. The reference is severed after the
    // navigation instead, which gets the same guarantee: the preview page can never reach
    // back into the editor through `window.opener`.
    const tab = window.open("", "_blank");
    try {
      const minted = await api.signPagePreview(page.id);
      const href = pagePreviewHref(minted, { siteUrl: sitePreviewUrl(), origin: window.location.href, resolve: (path) => api.resolve(path) });
      setPreview(href);
      // `replace`, so the blank placeholder is not a history entry the new tab's Back button
      // can return to.
      if (tab) {
        tab.opener = null;
        tab.location.replace(href);
      }
      // Best-effort: the clipboard needs a secure context and a permission, and the link is
      // rendered either way.
      await navigator.clipboard?.writeText(href).catch(() => {});
    } catch (e) {
      // Close the placeholder rather than stranding an about:blank tab, and SAY what went
      // wrong: minting fails closed when no preview secret is configured, and swallowing that
      // left a button that looked like it did nothing.
      tab?.close();
      setPreview(null);
      setError(errMsg(e));
    } finally {
      setMinting(false);
    }
  };

  return (
    <>
    <div className={`sticky ${BELOW_APP_BAR} z-20 -mx-[var(--pramen-gutter)] flex ${PAGE_TOOLBAR_H} items-center gap-3 border-b border-border bg-surface px-[var(--pramen-gutter)]`}>
      {/* First, because it is a fact ABOUT the page; among the buttons it read as another
          control. It stayed here rather than moving up with the title: publishing is done
          from this bar, so the state it changes has to stay on screen with it. */}
      <Pill status={page.status}>{statusLabel(page.status)}</Pill>
      <span className="flex-1" />
      {/* ONE line of truth about saving. Page fields and blocks autosave; this says so, and
          says when they have not finished, replacing two identically-labelled "Save" buttons
          that saved different halves of the screen and a third surface that saved silently. */}
      <span className="shrink-0 text-caption text-fg-subtle">
        {dirtyCount > 0 ? <span className="text-accent-strong">{i18n.tp("pageEditor.savingChanges", dirtyCount)}</span> : t("pageEditor.allSaved")}
      </span>
      <Button variant="secondary" size="sm" className="shrink-0" isDisabled={minting} onPress={() => void mintPreview()}>
        {minting ? t("pageEditor.minting") : t("pageEditor.preview")}
      </Button>
      {primary ? <Button size="sm" className="shrink-0" isDisabled={busy} onPress={() => onAct(primary.action)}>{primary.label}</Button> : null}
      {rest.length > 0 ? (
        <DropdownMenuTrigger>
          <Button variant="ghost" size="sm" className="shrink-0 px-2" aria-label={t("pageEditor.moreActions")}>⋯</Button>
          <DropdownMenu aria-label={t("pageEditor.morePageActions")} onAction={(k) => onAct(String(k))}>
            {rest.map((a) => <DropdownMenuItem key={a.action} id={a.action}>{a.label}</DropdownMenuItem>)}
          </DropdownMenu>
        </DropdownMenuTrigger>
      ) : null}
    </div>
    {/* The minted link is REVEALED rather than opened: the point of a preview link is to
        SEND it, and a popup blocker eating the click that produced it would leave nothing to
        copy. In flow rather than floating under the sticky bar, where it covered the first
        thing on the canvas with no way to move it, and dismissible, because it is a
        transient answer, not a permanent row. */}
    {preview ? (
      <div className="mt-3 flex items-center gap-2 rounded-lg bg-surface-muted px-3 py-2 text-caption">
        <span className="shrink-0 text-fg-subtle">{t("pageEditor.previewOpened")}</span>
        <a className="min-w-0 flex-1 truncate underline" href={preview} target="_blank" rel="noreferrer">{preview}</a>
        <Button variant="ghost" size="sm" className="shrink-0 px-2" aria-label={t("pageEditor.hidePreviewLink")} onPress={() => setPreview(null)}>✕</Button>
      </div>
    ) : null}
    </>
  );
}

export function PageEditor({ api, page, blockTypes, tab, onTab, onBack, backLabel, backHref, onChange, registerGuard }: {
  api: Api;
  page: Page;
  blockTypes: BlockType[];
  tab: InspectorTab;
  onTab: (t: InspectorTab) => void;
  onBack: () => void;
  /** The list this page belongs to: "Pages", or the content type's own name on a per-type
   * deployment, where back goes to that type's list and not the pooled one. */
  backLabel: string;
  /** `onBack`'s destination as an href, for the detail header. */
  backHref: string;
  onChange: (p: Page) => void;
  registerGuard: (fn: (() => boolean) | null) => void;
}) {
  const { t } = useI18n();
  // The detail crumb is the page's title. It was deliberately NOT published while the sticky
  // toolbar carried the title (that put it in the app bar 40px above where the toolbar already
  // said it). The title now lives in the detail header, which scrolls away with the page, so
  // the crumb is what keeps the open page named once it has.
  useCrumb(page.title);
  const [ct, setCt] = useState<ContentType | null>(null);
  const [assembled, setAssembled] = useState<AssembledPage | null>(null);
  const [err, setErr] = useState("");

  // Unsaved-changes guard. Every editable surface on the canvas (each BlockCard, plus the
  // page's own PageFields form, keyed "page") reports its dirty state up; while anything
  // is dirty, warn before leaving. PageFields must participate: for a content type with no
  // regions it is the ENTIRE editor, sitting right under the back button. Reorder/add/remove
  // keep local state (React reuses instances by key) so those don't lose edits and need no
  // guard; only unmounting the editor or a page unload discards them.
  //
  // Three exits, three mechanisms, one predicate (`confirmLeave`): the ← all pages buttons
  // ask directly, `beforeunload` covers refresh/close/off-site, and `registerGuard` publishes
  // it to the root layout so the topbar (wordmark, tabs, sign out) asks too: an in-app
  // navigation fires no `beforeunload`, so without that it would discard edits silently.
  const dirtyRef = useRef<Set<string>>(new Set());
  const [dirtyCount, setDirtyCount] = useState(0);
  const reportDirty = useCallback((id: string, isDirty: boolean) => {
    const s = dirtyRef.current;
    if (isDirty ? s.has(id) : !s.has(id)) return;
    if (isDirty) s.add(id);
    else s.delete(id);
    setDirtyCount(s.size);
  }, []);
  // Stable (reads `dirtyRef`, never state), so the layout can hold it for the editor's
  // whole lifetime. Synchronous by design, because a caller decides whether to navigate on the
  // return value, which a modal dialog could not answer in time.
  const confirmLeave = useCallback(
    () => dirtyRef.current.size === 0 || window.confirm(getI18n().tp("pageEditor.leaveUnsaved", dirtyRef.current.size)),
    [],
  );
  useEffect(() => {
    registerGuard(confirmLeave);
    return () => registerGuard(null);
  }, [registerGuard, confirmLeave]);

  const btBySlug = useMemo(() => new Map(blockTypes.map((b) => [b.slug, b])), [blockTypes]);

  const reload = useCallback(async () => {
    try {
      const [c, a] = await Promise.all([api.getContentType(page.typeId), api.getPagePreview(page.slug, page.locale)]);
      setCt(c ?? null);
      setAssembled(a);
    } catch (e) {
      setErr(errMsg(e));
    }
  }, [api, page.typeId, page.slug, page.locale]);
  useEffect(() => { reload(); }, [reload]);

  // Native prompt on refresh/close/off-site nav while there are unsaved edits.
  useEffect(() => {
    if (dirtyCount === 0) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirtyCount]);

  const regions: RegionDefinition[] = ct?.regions ?? [];
  /** The content type's PAGE-level fields, rendered on the canvas, not in the inspector. */
  const pageSchema: FieldDefinition[] = ct?.fieldsSchema ?? [];

  const patchRegion = (region: string, fn: (list: RenderedBlock[]) => RenderedBlock[]) =>
    setAssembled((prev) => (prev ? { ...prev, regions: { ...prev.regions, [region]: fn(prev.regions[region] ?? []) } } : prev));

  // Add a block, optionally AT an index (`at`) rather than appended: the Notion-style
  // insert-between. addBlock always appends server-side, so when `at` lands mid-list we
  // follow up with a reorderRegion to move the new placement into place.
  const addBlock = async (region: string, slug: string, at?: number) => {
    // Optimistic: show a placeholder immediately (no wait for the round trip), then
    // reconcile with the persisted row addBlock echoes, or roll it back on failure.
    const tempId = `tmp:${crypto.randomUUID()}`;
    const existingIds = (assembled?.regions[region] ?? []).map((b) => b.id);
    const index = at != null && at >= 0 && at < existingIds.length ? at : existingIds.length;
    patchRegion(region, (list) => {
      const next = [...list];
      next.splice(index, 0, { id: tempId, block_id: tempId, block_type: slug, title: null, fields: {}, is_shared: false, pending: true });
      return next;
    });
    try {
      const { block, placement } = await api.call<{
        block: { id: string; title?: string | null; fields?: FieldValues | null };
        placement: { id: string; isShared?: boolean | number };
      }>("addBlock", { pageId: page.id, blockTypeSlug: slug, region, fields: {} });
      const rb: RenderedBlock = {
        id: String(placement.id),
        block_id: String(block.id),
        block_type: slug,
        title: block.title ?? null,
        fields: block.fields ?? {},
        is_shared: Boolean(placement.isShared),
      };
      patchRegion(region, (list) => list.map((b) => (b.id === tempId ? rb : b)));
      // Inserted mid-list: the server appended, so persist the intended order (this
      // reloads, like a drag-reorder does).
      if (index < existingIds.length) {
        const order = [...existingIds];
        order.splice(index, 0, rb.id);
        await reorder(region, order);
      }
    } catch (e) {
      patchRegion(region, (list) => list.filter((b) => b.id !== tempId));
      setErr(errMsg(e));
    }
  };
  const removeBlock = async (b: RenderedBlock) => {
    try {
      await api.call("removeBlock", { pageBlockId: b.id });
      await reload();
    } catch (e) {
      setErr(errMsg(e));
    }
  };
  const reorder = async (region: string, order: string[]) => {
    // Optimistic: the cards move the moment the block is dropped (or an arrow pressed). They
    // used to stay put until the round trip AND a full reload were back, so on a real network
    // a drop looked like it had not taken, and editors dragged the block a second time. Cards
    // are keyed by placement id, so reordering moves them without remounting their editors.
    patchRegion(region, (list) => {
      const byId = new Map(list.map((b) => [b.id, b]));
      const moved = order.map((id) => byId.get(id)).filter((b): b is RenderedBlock => !!b);
      return moved.length === list.length ? moved : list;
    });
    try {
      await api.call("reorderRegion", { pageId: page.id, region, order });
    } catch (e) {
      setErr(errMsg(e));
    }
    // Either way, settle on what the server has: after a failure that puts the cards back.
    await reload();
  };

  // Patch a block's raw fields into local state after an inline save: keeps the collapsed
  // preview fresh without a full reload (which would remount every editor + lose caret/focus).
  const patchBlockFields = useCallback((placementId: string, fields: FieldValues) => {
    setAssembled((prev) => {
      if (!prev) return prev;
      const next: Record<string, RenderedBlock[]> = {};
      for (const [name, list] of Object.entries(prev.regions)) next[name] = list.map((b) => (b.id === placementId ? { ...b, fields } : b));
      return { ...prev, regions: next };
    });
  }, []);

  // Drag-to-reorder within a region. `from` is the dragged block's index, `slot` the GAP it
  // would land in (0 = above the first card, n = below the last), see `dropSlot`. Hovering a
  // card picks the gap above or below it by which half the pointer is in, hovering a gap
  // picks that gap, and the drop commits via reorderRegion. Confined to the region it
  // started in.
  //
  // It used to target CARDS: the hovered card got a ring and the block took its index. That
  // left the gaps between cards dead (a drop there did nothing at all), and the ring could not
  // say whether the block would land above or below the card, which depended on the drag's
  // direction. Editors read both as drag and drop "sometimes not working".
  const [drag, setDrag] = useState<{ region: string; from: number; slot: number } | null>(null);
  const beginDrag = (region: string, i: number) => setDrag({ region, from: i, slot: i });
  const hoverDrag = (region: string, slot: number) => setDrag((d) => (d && d.region === region && d.slot !== slot ? { ...d, slot } : d));
  const cancelDrag = () => setDrag(null);
  const dropDrag = (region: string) => {
    setDrag(null);
    if (!drag || drag.region !== region) return;
    const ids = (assembled?.regions[region] ?? []).map((b) => b.id);
    const next = moveToSlot(ids, drag.from, drag.slot);
    if (next !== ids) reorder(region, next);
  };
  useDragAutoScroll(drag !== null);

  const [acting, setActing] = useState(false);
  /** Run a workflow transition from the toolbar. */
  const act = async (name: string) => {
    // Taking the page away asks first: the toolbar menu is one click from either.
    if (name === "archivePage" && !window.confirm(t("pageEditor.confirmArchive", { title: page.title }))) return;
    if (name === "deletePage" && !window.confirm(t("pageEditor.confirmDelete", { title: page.title }))) return;
    setActing(true);
    try {
      // `approve` is bound to the content on screen: the server publishes only if the page
      // still hashes to what this preview showed, so an edit made while it sat in review
      // cannot be approved unseen.
      const input: RpcInput = { pageId: page.id };
      if (name === "approve") {
        // The hash from the last load goes stale with every edit made HERE (inline saves,
        // optimistic adds and reorders patch the screen without a reload), so the first
        // approve after one used to 409. Take the server's current page instead, and send ITS
        // hash only if every value that hash covers equals what this screen holds; any
        // difference (someone else's edit, or a shape this screen can't vouch for) shows the
        // fresh page for a new review instead. The server still checks the hash either way.
        const fresh = await api.getPagePreview(page.slug, page.locale);
        const unchanged = assembled !== null && matchesScreen(fresh, { ...assembled.page, ...page }, assembled.regions);
        setAssembled(fresh);
        if (!unchanged) {
          setErr(t("pageEditor.approveChanged"));
          return;
        }
        input.expectedContentHash = fresh.contentHash;
      }
      const r = await api.call<{ page?: Page }>(name, input);
      // A deleted page has no screen left to show: back to the list it was on.
      if (name === "deletePage") {
        onBack();
        return;
      }
      if (r?.page) onChange(r.page);
    } catch (e) {
      setErr(errMsg(e));
      // A refused approval means the content moved: show what is there now, so the next
      // Approve is a decision about it.
      if (name === "approve") await reload();
    } finally {
      setActing(false);
    }
  };


  return (
    <div className="px-[var(--pramen-gutter)] pb-16">
      <DetailHeader title={page.title} parent={backLabel} href={backHref} onBack={() => { if (confirmLeave()) onBack(); }} />
      <PageToolbar page={page} dirtyCount={dirtyCount} busy={acting} onAct={act} />
      {err ? <Banner>{err}</Banner> : null}

      {/* Two columns, always. There was a third, an outline listing each region and its block
          count, and it was a table of contents for a document that is almost never longer
          than the screen: the canvas already prints the same region names, in the same order,
          a column away, and the count it added is what "is this region empty" looks like when
          you look at it. Its one real service, jumping to a far region, is scrolling on a page
          you are already scrolling. The region headings below are sticky instead, which is the
          orientation an outline was standing in for. */}
      <div className="mt-4 grid items-start gap-6 grid-cols-[minmax(0,1fr)_340px] max-[980px]:grid-cols-1">

      {/* The canvas: regions are titled sections, each a column of block cards. `pl-8`
          reserves the left gutter that each card's drag handle occupies on hover. */}
      <div className="min-w-0 py-1.5 pl-8 pr-2">
        {/* The page's own fields are CONTENT, so they belong on the canvas at full width,
            not in the inspector. For a content type with no regions (a fixed layout, all
            of it page fields) this is the entire editor; the canvas is never empty. */}
        {pageSchema.length ? (
          <PageFields api={api} page={page} schema={pageSchema} initialFields={(assembled?.page.fields as FieldValues) ?? {}} onDirtyChange={reportDirty} onError={setErr} />
        ) : null}
        {regions.map((r) => {
          const blocks = assembled?.regions[r.name] ?? [];
          const allowed = r.allowedTypes && r.allowedTypes.length ? r.allowedTypes : blockTypes.map((b) => b.slug);
          return (
            <div className="mb-10" key={r.name}>
              {/* Sticky, under the app bar + toolbar: on a long page the heading is the only
                  thing that says which slot of the layout you are editing, and scrolling used
                  to take it away. `bg-surface` because it now passes over content. */}
              <div className={`sticky ${BELOW_PAGE_TOOLBAR} z-10 -mx-2 mb-1 bg-surface px-2 py-1 text-caption font-medium uppercase tracking-wide text-fg-subtle`}>{r.label ?? r.name}</div>
              {blocks.map((b, i) => (
                <div key={b.id}>
                  {/* Between-blocks insert point, always visible, adding AT index i. Only
                      BETWEEN two cards: one above the first card was an "insert here" that sat
                      between nothing, and in a one-block region it stood a card away from the
                      end inserter below, two controls for one job. A block goes first by
                      adding it and moving it up. The same gap is where a dragged block lands
                      (slot i), above the first card too, where the gap has no inserter. */}
                  <DropGap
                    dragActive={drag?.region === r.name}
                    marked={dropMarked(drag, r.name, i)}
                    onOver={() => hoverDrag(r.name, i)}
                    onDrop={() => dropDrag(r.name)}
                  >
                    {i > 0 ? <Inserter compact allowed={allowed} btBySlug={btBySlug} onAdd={(slug) => addBlock(r.name, slug, i)} /> : null}
                  </DropGap>
                  <BlockCard
                    api={api}
                    block={b}
                    blockType={btBySlug.get(b.block_type)}
                    isFirst={i === 0}
                    isLast={i === blocks.length - 1}
                    onMove={(d) => reorderMove(blocks, r.name, i, d, reorder)}
                    onRemove={() => removeBlock(b)}
                    onPatch={patchBlockFields}
                    onDirtyChange={reportDirty}
                    onError={setErr}
                    dragging={drag?.region === r.name && drag.from === i}
                    dragActive={drag?.region === r.name}
                    onDragStartBlock={() => beginDrag(r.name, i)}
                    onDragOverBlock={(lowerHalf) => hoverDrag(r.name, lowerHalf ? i + 1 : i)}
                    onDropBlock={() => dropDrag(r.name)}
                    onDragEndBlock={cancelDrag}
                  />
                </div>
              ))}
              {/* End inserter, which appends; below the last card is the last drop slot. */}
              <DropGap
                dragActive={drag?.region === r.name}
                marked={dropMarked(drag, r.name, blocks.length)}
                onOver={() => hoverDrag(r.name, blocks.length)}
                onDrop={() => dropDrag(r.name)}
              >
                <div className="mt-1">
                  <Inserter allowed={allowed} btBySlug={btBySlug} onAdd={(slug) => addBlock(r.name, slug)} />
                </div>
              </DropGap>
            </div>
          );
        })}
        {regions.length === 0 && pageSchema.length === 0
          ? <p className="text-fg-subtle">{t("pageEditor.noFieldsOrRegions")}</p>
          : null}
      </div>

      <aside className={`sticky ${BELOW_PAGE_TOOLBAR} ${INSPECTOR_MAX_H} overflow-auto rounded-panel border border-border bg-surface-card p-5`}>
        <PageSettingsTabs api={api} page={page} tab={tab} onTab={onTab} onSaved={onChange} onError={setErr} />
      </aside>
      </div>
    </div>
  );
}


/** A page's settings (basics, SEO, languages, tags, history) as a tab strip and the selected
 * panel. ONE component in two places: the page editor's inspector and the settings dialog
 * the page list opens from a row, so the two cannot drift. */
function PageSettingsTabs({ api, page, tab, onTab, onSaved, onError }: {
  api: Api;
  page: Page;
  tab: InspectorTab;
  onTab: (tab: InspectorTab) => void;
  onSaved: (page: Page) => void;
  onError: (message: string) => void;
}) {
  const { cms: { multilingual, siteFurniture, canEdit } } = useApp();
  const { t } = useI18n();
  return (
    <>
      {/* A real tab strip, not five ghost buttons that read as filter chips: the selected
          one is underlined and Capitalised, so which panel you are in is visible without
          comparing background tints. */}
      <div className="-mt-1 mb-4 flex gap-1 border-b border-border">
        {visibleTabs(multilingual, siteFurniture).map((name) => (
          <button
            key={name}
            type="button"
            {...(tab === name ? { "aria-current": "true" as const } : {})}
            className={`-mb-px border-b-2 px-2 pb-2 pt-1 text-sm ${tab === name ? "border-fg font-medium text-fg" : "border-transparent text-fg-muted hover:text-fg"}`}
            onClick={() => onTab(name)}
          >
            {t(INSPECTOR_TAB_KEYS[name])}
          </button>
        ))}
      </div>
      {tab === "settings" ? <PageMeta api={api} page={page} onSaved={onSaved} onError={onError} /> : null}
      {tab === "seo" ? <SeoPanel api={api} page={page} onError={onError} /> : null}
      {tab === "i18n" && multilingual ? <I18n api={api} page={page} onError={onError} /> : null}
      {tab === "terms" ? <PageTerms api={api} pageId={page.id} canEdit={canEdit} onError={onError} /> : null}
      {tab === "audit" ? <AuditLog api={api} pageId={page.id} onError={onError} /> : null}
    </>
  );
}

/** A page's settings in a dialog, opened from the page list's row menu: the same panels as
 * the editor's inspector, without opening the editor. The page is fetched wide by id (the list
 * holds five columns). Errors stay in the dialog. */
function PageSettingsDialog({ api, pageId, onClose }: { api: Api; pageId: string; onClose: () => void }) {
  const { t } = useI18n();
  const [page, setPage] = useState<Page | null>(null);
  const [tab, setTab] = useState<InspectorTab>("settings");
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    api.getPageById(pageId)
      .then((p) => { if (live) { if (p) setPage(p); else setError(t("pages.settings.missing")); } })
      .catch((e) => { if (live) setError(errMsg(e)); });
    return () => { live = false; };
  }, [api, pageId, t]);
  return (
    <Modal onClose={onClose} size="lg" title={page ? t("pages.settings.title", { title: page.title || t("common.untitled") }) : t("pageEditor.tab.settings")}>
      {error ? <p role="alert" className="mb-3 text-small text-danger">{error}</p> : null}
      {page ? (
        // A stale error goes with the panel it came from (a tab change) or with a save that
        // went through, so a fixed problem does not stay on screen.
        <PageSettingsTabs api={api} page={page} tab={tab} onTab={(next) => { setError(""); setTab(next); }} onSaved={(p) => { setError(""); setPage(p); }} onError={setError} />
      ) : !error ? (
        <p className="text-fg-subtle">{t("common.loading")}</p>
      ) : null}
    </Modal>
  );
}

/**
 * A gap between block cards, as a drop target while a block of the region is dragged. The
 * marker is a line IN the gap, where the block will land; a ring around a card could not say
 * whether that was above it or below. Zero-height above the first card, so the canvas does
 * not shift when a drag starts; the line overhangs it instead.
 */
function DropGap({ dragActive, marked, onOver, onDrop, children }: {
  dragActive: boolean;
  marked: boolean;
  onOver: () => void;
  onDrop: () => void;
  children?: ReactNode;
}) {
  return (
    <div
      className="relative"
      onDragOver={dragActive ? (e) => { e.preventDefault(); onOver(); } : undefined}
      onDrop={dragActive ? (e) => { e.preventDefault(); onDrop(); } : undefined}
    >
      {marked ? <div aria-hidden className="pointer-events-none absolute inset-x-0 top-1/2 z-10 h-1 -translate-y-1/2 rounded-full bg-brand-green" /> : null}
      {children}
    </div>
  );
}

// A single block, edited inline: the block IS its editor. Fields render in place (rich text
// as the WYSIWYG, media as a thumbnail picker). Edits are held locally and committed only on
// an explicit Save: the header + footer show an "unsaved" state until you do, and nothing is
// written until you click Save. Collapse folds it to a one-line plain-text preview.
function BlockCard({ api, block, blockType, isFirst, isLast, onMove, onRemove, onPatch, onDirtyChange, onError, dragging, dragActive, onDragStartBlock, onDragOverBlock, onDropBlock, onDragEndBlock }: {
  api: Api;
  block: RenderedBlock;
  blockType: BlockType | undefined;
  isFirst: boolean;
  isLast: boolean;
  onMove: (dir: number) => void;
  onRemove: () => void;
  onPatch: (placementId: string, fields: FieldValues) => void;
  onDirtyChange: (placementId: string, dirty: boolean) => void;
  onError: (s: string) => void;
  dragging: boolean;
  /** A block of this card's region is being dragged, so the card is a drop target. */
  dragActive: boolean;
  onDragStartBlock: () => void;
  /** `lowerHalf`: the pointer is in the card's lower half, so the block lands below it. */
  onDragOverBlock: (lowerHalf: boolean) => void;
  onDropBlock: () => void;
  onDragEndBlock: () => void;
}) {
  const { t } = useI18n();
  const [fields, setFields] = useState<FieldValues | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const saved = useRef<string>(""); // JSON of the last-persisted fields: the dirty baseline
  const cardRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const blockId = block.block_id;
  const placementId = block.id;

  // Load RAW fields (media as ids, richtext as a document tree) so the value round-trips on save.
  // A pending optimistic block has no persisted row yet, so start empty and skip the fetch
  // (its temp id would 404); when it reconciles to real ids the card remounts and fetches.
  useEffect(() => {
    if (block.pending) { setFields({}); saved.current = "{}"; return; }
    let alive = true;
    api.call<{ fields?: FieldValues }>("getBlock", { blockId }).then((b) => {
      if (!alive) return;
      const f = b?.fields ?? {};
      setFields(f);
      saved.current = JSON.stringify(f);
    }).catch((e) => onError(errMsg(e)));
    return () => { alive = false; };
  }, [api, blockId, onError, block.pending]);

  const dirty = fields != null && JSON.stringify(fields) !== saved.current;

  // Writes the block. Fired by the debounced autosave below AND by the manual "Save
  // now" button (which also serves as the retry path if an autosave fails). Idempotent:
  // no-ops when nothing changed since the last persist.
  const save = useCallback(async () => {
    if (block.pending || fields == null) return;
    const snapshot = JSON.stringify(fields);
    if (snapshot === saved.current) return;
    setSaveState("saving");
    try {
      await api.call("updateBlock", { blockId, fields });
      saved.current = snapshot;
      onPatch(placementId, fields);
      setSaveState("saved");
      setTimeout(() => setSaveState((s) => (s === "saved" ? "idle" : s)), 1500);
    } catch (e) {
      onError(errMsg(e));
      setSaveState("idle");
    }
  }, [api, blockId, placementId, fields, onPatch, onError, block.pending]);

  // Debounced autosave: persist ~800ms after the last edit (Notion-style). Keyed on
  // `fields`, so it fires only on an actual edit: a failed save leaves `fields`
  // unchanged and does NOT auto-retry (no hot loop); the next edit, or the manual
  // Save button, retries. The editor's unsaved guard still covers the debounce window
  // if you navigate away mid-edit.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (fields == null || block.pending) return;
    if (JSON.stringify(fields) === saved.current) return; // not dirty
    const t = setTimeout(() => void saveRef.current(), 800);
    return () => clearTimeout(t);
  }, [fields, block.pending]);

  const change = (next: FieldValues) => setFields(next);

  // Report dirty state up (for the editor's leave/unload guard); clear it on unmount so a
  // removed block never leaves a stale "unsaved" flag behind.
  useEffect(() => { onDirtyChange(placementId, dirty); }, [dirty, placementId, onDirtyChange]);
  useEffect(() => () => { onDirtyChange(placementId, false); }, [placementId, onDirtyChange]);

  const schema: FieldDefinition[] = blockType?.fieldsSchema ?? [];
  const name = blockType?.name ?? block.block_type;

  const startDrag = (e: DragEvent) => {
    // The header, not the whole card, as the drag image: an expanded card is often taller
    // than the screen, and dragging a translucent copy of all of it covered the very gaps
    // the block was being dropped into.
    if (headerRef.current) e.dataTransfer.setDragImage(headerRef.current, 12, 12);
    e.dataTransfer.effectAllowed = "move";
    // Firefox needs a payload to start a drag; it is empty so a drop on a rich-text field
    // pastes nothing (see the repeater handle in fields.tsx).
    e.dataTransfer.setData("text/plain", "");
    onDragStartBlock();
  };

  return (
    // One card per block. It used to be a chrome-less inline row, which read as one long
    // form: editors could not tell where a block ended and the next began, with a page of
    // eight blocks being eight runs of fields under a faded type label. The border and card
    // surface are that boundary. While a block of the region is dragged the card is a drop
    // target, and which half the pointer is in says whether the block lands above or below
    // it. What starts a drag is the ⠿ handle in the gutter and the header row, never the
    // fields, so dragging never fights the inline text selection.
    <div
      ref={cardRef}
      className={`group relative rounded-lg border border-border bg-surface-card px-3 py-2 transition-colors ${dragging ? "opacity-40" : ""} ${block.pending ? "pointer-events-none opacity-60" : ""}`}
      // Only while a BLOCK is dragged. Accepting every drag made the card a drop target for
      // anything (a repeater row, a file from the desktop) and swallowed it.
      onDragOver={dragActive ? (e) => {
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        onDragOverBlock(dropInLowerHalf(e.clientY, r.top, r.height));
      } : undefined}
      onDrop={dragActive ? (e) => { e.preventDefault(); onDropBlock(); } : undefined}
    >
      {/* Left gutter: drag handle, sitting in the canvas's pl-8. Faint at rest rather than
          hidden: at opacity 0 it showed only to a pointer already over the card, and editors
          did not know the cards could be dragged at all. */}
      <span
        draggable
        onDragStart={startDrag}
        onDragEnd={onDragEndBlock}
        className="absolute -left-6 top-1.5 cursor-grab select-none px-1 text-fg-subtle opacity-50 transition-opacity hover:text-fg group-hover:opacity-100 active:cursor-grabbing"
        title={t("blocks.dragToReorder")}
      >⠿</span>

      {/* Header: the block's type label is the card's title, so it is at full strength; the
          state and the actions stay quieter beside it. The whole row is a drag handle too:
          the ⠿ glyph alone is a small target to aim for. */}
      <div ref={headerRef} draggable onDragStart={startDrag} onDragEnd={onDragEndBlock} className="flex cursor-grab items-center gap-2 active:cursor-grabbing" title={t("blocks.dragToReorder")}>
        <button type="button" className="w-4 shrink-0 text-fg-muted hover:text-fg" title={collapsed ? t("blocks.expand") : t("blocks.collapse")} aria-label={collapsed ? t("blocks.expand") : t("blocks.collapse")} onClick={() => setCollapsed((c) => !c)}>{collapsed ? "▸" : "▾"}</button>
        <span className="text-caption font-semibold uppercase tracking-wide text-fg">{name}</span>
        {block.is_shared ? <span className="text-caption text-accent-strong">{t("blocks.shared")}</span> : null}
        <span className={`text-caption ${dirty && saveState !== "saving" ? "text-accent-strong" : "text-fg-subtle"}`}>{saveState === "saving" ? t("blocks.saving") : saveState === "saved" ? t("blocks.saved") : dirty ? t("blocks.unsaved") : ""}</span>
        <span className="flex-1" />
        {/* Quieter at rest, so a page of cards is not a column of red ✕s; full strength under
            the pointer or keyboard focus anywhere in the card. */}
        <div className="flex items-center opacity-60 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          <Button variant="ghost" size="sm" aria-label={t("blocks.moveUp")} isDisabled={isFirst} onPress={() => onMove(-1)}>↑</Button>
          <Button variant="ghost" size="sm" aria-label={t("blocks.moveDown")} isDisabled={isLast} onPress={() => onMove(1)}>↓</Button>
          <Button variant="ghost" size="sm" aria-label={t("blocks.remove")} className="text-danger" onPress={onRemove}>✕</Button>
        </div>
      </div>

      {collapsed ? (
        <div className="cursor-pointer truncate pb-1 pl-6 text-small text-fg-subtle" onClick={() => setCollapsed(false)}>
          {fields == null ? "…" : blockPreview(fields) || <span className="italic">{t("blocks.empty")}</span>}
        </div>
      ) : (
        <div className="pb-1 pl-6">
          {fields == null ? (
            <p className="text-small text-fg-subtle">{t("blocks.loading")}</p>
          ) : schema.length === 0 ? (
            <p className="text-small text-fg-subtle">{t("blocks.noFields")}</p>
          ) : (
            <>
              <FieldForm schema={schema} value={fields} onChange={change} api={api} />
              {dirty || saveState === "saving" ? (
                <div className="mt-2 flex items-center gap-2">
                  <Button variant="secondary" size="sm" onPress={() => void save()} isDisabled={!dirty || saveState === "saving" || block.pending}>
                    {saveState === "saving" ? t("common.saving") : t("blocks.saveNow")}
                  </Button>
                  <span className="text-caption text-fg-subtle">{saveState === "saving" ? "" : t("blocks.autosaving")}</span>
                </div>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// Notion-style block inserter, the page-canvas analogue of the BlockEditor's `/`
// palette. A slim "＋ Add block" affordance expands into a searchable list of the
// region's allowed block types (type to filter; ↑/↓ + Enter to pick, Esc/blur to
// close). The full one appends to the region; the `compact` one between two blocks
// inserts at that index. Exported for tests.
export function Inserter({ allowed, btBySlug, onAdd, compact }: { allowed: string[]; btBySlug: Map<string, BlockType>; onAdd: (slug: string) => void; compact?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const items = useMemo(() => {
    const list = allowed.map((slug) => ({ slug, name: btBySlug.get(slug)?.name ?? slug }));
    const s = q.trim().toLowerCase();
    return s ? list.filter((x) => x.name.toLowerCase().includes(s) || x.slug.toLowerCase().includes(s)) : list;
  }, [allowed, btBySlug, q]);

  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);
  useEffect(() => { setIdx(0); }, [q]);

  const close = () => { setOpen(false); setQ(""); };
  const pick = (slug?: string) => { if (slug) onAdd(slug); close(); };

  if (!open) {
    // Compact: the between-blocks divider. It is always THERE, faint, with its label: it
    // used to be a 12px strip at opacity 0 that showed only under a pointer resting exactly
    // in the gap, so editors concluded a block could only be added at the end. Hover and
    // keyboard focus bring it to full strength.
    if (compact) {
      return (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="flex h-8 w-full items-center gap-2 text-fg-muted opacity-80 transition-opacity hover:text-brand-green hover:opacity-100 focus-visible:opacity-100"
        >
          <span className="h-px flex-1 bg-current opacity-40" />
          <span className="flex items-center gap-1 text-caption leading-none">
            <span aria-hidden="true">＋</span>
            {t("blocks.insertHere")}
          </span>
          <span className="h-px flex-1 bg-current opacity-40" />
        </button>
      );
    }
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-2 rounded-lg px-1 py-1.5 text-left text-small text-fg-subtle opacity-70 transition-colors hover:bg-surface-muted hover:text-fg-muted hover:opacity-100"
      >
        <span className="text-base leading-none">＋</span>
        <span>{t("blocks.add")}</span>
      </button>
    );
  }
  return (
    <div className="rounded-lg border border-border bg-surface-card p-1 shadow-md">
      <input
        ref={inputRef}
        value={q}
        placeholder={t("blocks.filter")}
        spellCheck={false}
        className="mb-1 w-full rounded-md bg-surface px-2.5 py-1.5 text-small text-fg outline-none placeholder:text-fg-subtle"
        onChange={(e) => setQ(e.target.value)}
        onBlur={() => setTimeout(close, 120)}
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
          else if (e.key === "ArrowDown") { e.preventDefault(); setIdx((n) => (n + 1) % Math.max(items.length, 1)); }
          else if (e.key === "ArrowUp") { e.preventDefault(); setIdx((n) => (n - 1 + Math.max(items.length, 1)) % Math.max(items.length, 1)); }
          else if (e.key === "Enter") { e.preventDefault(); pick(items[idx]?.slug); }
        }}
      />
      <div className="max-h-64 overflow-auto">
        {items.length === 0 ? (
          <div className="px-2.5 py-2 text-small text-fg-subtle">{t("blocks.noMatches")}</div>
        ) : (
          items.map((x, n) => (
            <button
              key={x.slug}
              type="button"
              onMouseEnter={() => setIdx(n)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(x.slug)}
              className={`flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-small ${n === idx ? "bg-surface-muted text-fg" : "text-fg-muted hover:bg-surface-muted"}`}
            >
              {x.name}
            </button>
          ))
        )}
      </div>
    </div>
  );
}

/**
 * Page META: title / slug / locale. Settings, not content, so it lives in the inspector.
 *
 * Split from the page's FIELDS (below) because the two are different things: the fields
 * are what the page SAYS, and burying them in a 400px inspector made a page whose content
 * type has no regions look empty: a wide, blank canvas next to a cramped form.
 */
function PageMeta({ api, page, onSaved, onError }: { api: Api; page: Page; onSaved: (p: Page) => void; onError: (s: string) => void }) {
  const { cms: { multilingual, locales } } = useApp();
  const { t } = useI18n();
  const [title, setTitle] = useState(page.title);
  const [slug, setSlug] = useState(page.slug);
  const [locale, setLocale] = useState(page.locale);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => { setTitle(page.title); setSlug(page.slug); setLocale(page.locale); }, [page.id, page.title, page.slug, page.locale]);

  // Disabled until something actually differs, so the button says whether there is anything
  // to save rather than inviting a no-op write on every visit to the tab.
  const changed = title !== page.title || slug.trim() !== page.slug || (multilingual && locale !== page.locale);

  const save = async () => {
    setBusy(true);
    try {
      // Meta only: `fields` is deliberately omitted so saving here can never clobber
      // content edited in the canvas (updatePage patches only what it is given).
      // `locale` is sent ONLY where it is editable. On a single-locale deployment there is
      // no control for it, so including it would blind-overwrite whatever the row holds
      // with mount-time state, reverting an import or another editor's change through a
      // field this user cannot see. `updatePage` treats an absent key as no-change.
      const patch = multilingual ? { title, slug: slug.trim(), locale } : { title, slug: slug.trim() };
      const r = await api.call<{ page?: Page }>("updatePage", { pageId: page.id, ...patch });
      if (r?.page) onSaved(r.page);
      setOk(true);
      setTimeout(() => setOk(false), 1500);
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {ok ? <Banner ok>{t("pageEditor.saved")}</Banner> : null}
      <Input label={t("pageEditor.titleLabel")} value={title} onChange={setTitle} />
      <Input label={t("pageEditor.slugLabel")} value={slug} onChange={setSlug} />
      {/* A SELECT over the declared locales, not free text: a typo'd or blank locale saves
          fine, previews fine (the editor round-trips the same string) and then 404s on the
          live site, which is the hardest kind of wrong to see. */}
      {multilingual ? (
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium text-fg">{t("pageEditor.locale")}</span>
          <select className={CONTROL} value={locale} onChange={(e) => setLocale(e.target.value)}>
            {locales.includes(locale) ? null : <option value={locale}>{t("pageEditor.localeUndeclared", { locale: locale || t("pageEditor.localeUnset") })}</option>}
            {locales.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        </label>
      ) : null}
      {/* Explicit, unlike the canvas: a slug is the page's URL, and autosaving one keystroke
          at a time would publish `/ab`, `/abo`, `/abou` as real addresses and race the
          uniqueness check on every one. Named for what it saves, since it is no longer the
          only Save on screen by accident. */}
      <Button onPress={save} isDisabled={busy || !changed || !title.trim() || !slug.trim()}>
        {busy ? t("common.saving") : t("pageEditor.saveSettings")}
      </Button>
    </div>
  );
}

/** The page's own FIELDS, its content. Rendered in the canvas, at full width. */
function PageFields({ api, page, schema, initialFields, onDirtyChange, onError }: { api: Api; page: Page; schema: FieldDefinition[]; initialFields: FieldValues; onDirtyChange: (id: string, dirty: boolean) => void; onError: (s: string) => void }) {
  const { t } = useI18n();
  const [fields, setFields] = useState<FieldValues>(initialFields);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");

  // Dirty is DERIVED from a snapshot of what's persisted, the way BlockCard does it, not a
  // one-way flag set on every keystroke. Typing a character and deleting it again leaves the
  // form matching the store, and the guard this feeds now fronts the whole topbar: a sticky
  // flag would mean confirming your way past a prompt with nothing to save.
  const saved = useRef(JSON.stringify(initialFields));
  const dirty = JSON.stringify(fields) !== saved.current;

  // Re-seed the form ONLY when the editor switches to a different page, never on a mere
  // `initialFields` identity change. Every reload() (add/remove/reorder a block, save the
  // slug) replaces `assembled` wholesale, and when `page.fields` is SQL NULL the caller's
  // `?? {}` fallback mints a fresh object on EVERY render, so keying off the object would
  // silently drop in-progress edits and clear the "● unsaved" badge with no warning.
  const seededFor = useRef(page.id);
  useEffect(() => {
    if (seededFor.current === page.id) return;
    seededFor.current = page.id;
    setFields(initialFields);
    saved.current = JSON.stringify(initialFields);
  }, [page.id, initialFields]);

  // Join the editor's unsaved-changes guard (mirrors BlockCard).
  useEffect(() => { onDirtyChange("page", dirty); }, [dirty, onDirtyChange]);
  useEffect(() => () => { onDirtyChange("page", false); }, [onDirtyChange]);

  // AUTOSAVED, on the same 800ms debounce a block uses, because this is the same thing a
  // block is: content on the canvas. It used to carry its own "Save" button, which sat a
  // column away from the inspector's identically-labelled one and saved the other half of the
  // screen, while the blocks between them saved silently. Three save models on one screen.
  const save = useCallback(async () => {
    // Snapshot BEFORE the round trip: an edit made while it's in flight must stay dirty.
    const snapshot = JSON.stringify(fields);
    if (snapshot === saved.current) return;
    setSaveState("saving");
    try {
      await api.call("updatePage", { pageId: page.id, fields });
      saved.current = snapshot;
      setSaveState("saved");
      setTimeout(() => setSaveState((st) => (st === "saved" ? "idle" : st)), 1500);
    } catch (e) {
      onError(errMsg(e));
      setSaveState("idle");
    }
  }, [api, page.id, fields, onError]);

  // Keyed on `fields`, so it fires only on an actual edit: a failed save leaves them
  // unchanged and does NOT auto-retry (no hot loop); the next edit does. The leave guard
  // above still covers the debounce window.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!dirty) return;
    const t = setTimeout(() => void saveRef.current(), 800);
    return () => clearTimeout(t);
  }, [fields, dirty]);

  return (
    <div className="mb-10">
      <div className="mb-1 flex items-center gap-2">
        {/* NOT "Content". A region is very often named `content`, and the two headings then
            sat one above the other on the same canvas, both reading CONTENT and meaning
            different things. These are the page's OWN fields. */}
        <span className="text-caption font-medium uppercase tracking-wide text-fg-subtle">{t("pageEditor.pageFields")}</span>
        <span className={`text-caption ${dirty && saveState !== "saving" ? "text-accent-strong" : "text-fg-subtle"}`}>
          {saveState === "saving" ? t("blocks.saving") : saveState === "saved" ? t("blocks.saved") : dirty ? t("blocks.unsaved") : ""}
        </span>
      </div>
      <FieldForm schema={schema} value={fields} onChange={setFields} api={api} />
    </div>
  );
}

function SeoPanel({ api, page, onError }: { api: Api; page: Page; onError: (s: string) => void }) {
  const { t } = useI18n();
  const [f, setF] = useState({ metaTitle: page.metaTitle ?? "", metaDescription: page.metaDescription ?? "", canonicalUrl: page.canonicalUrl ?? "", robots: page.robots ?? "", ogTitle: page.ogTitle ?? "", ogDescription: page.ogDescription ?? "" });
  const [ok, setOk] = useState(false);
  const save = async () => {
    try {
      await api.call("updatePageSeo", { pageId: page.id, ...f });
      setOk(true);
      setTimeout(() => setOk(false), 1500);
    } catch (e) {
      onError(errMsg(e));
    }
  };
  const F = (k: keyof typeof f, label: string, area = false) =>
    area ? (
      <Textarea label={label} value={f[k]} onChange={(v) => setF({ ...f, [k]: v })} />
    ) : (
      <Input label={label} value={f[k]} onChange={(v) => setF({ ...f, [k]: v })} />
    );
  return (
    <div className="flex flex-col gap-4">
      <Section>{t("seo.heading")}</Section>
      {ok ? <Banner ok>{t("pageEditor.saved")}</Banner> : null}
      {F("metaTitle", t("seo.metaTitle"))}
      {F("metaDescription", t("seo.metaDescription"), true)}
      {F("canonicalUrl", t("seo.canonicalUrl"))}
      {F("robots", t("seo.robots"))}
      {F("ogTitle", t("seo.ogTitle"))}
      {F("ogDescription", t("seo.ogDescription"), true)}
      <Button className="w-full" onPress={save}>{t("seo.save")}</Button>
    </div>
  );
}

function I18n({ api, page, onError }: { api: Api; page: Page; onError: (s: string) => void }) {
  const { t } = useI18n();
  const [translations, setTranslations] = useState<{ id: string; locale: string; slug: string; status: string }[]>([]);
  const [locale, setLocale] = useState("");
  const refresh = useCallback(() => api.call<typeof translations>("listTranslations", { pageId: page.id }).then(setTranslations).catch((e) => onError(errMsg(e))), [api, page.id, onError]);
  useEffect(() => { refresh(); }, [refresh]);
  const create = async () => {
    try {
      await api.call("createTranslation", { pageId: page.id, locale });
      setLocale("");
      refresh();
    } catch (e) {
      onError(errMsg(e));
    }
  };
  return (
    <div>
      <Section>{t("pageEditor.translations")}</Section>
      <div className="flex flex-col gap-2">
        {translations.map((tr) => (
          <div className={ROW} key={tr.id}>
            <span className="flex-1 truncate font-medium">{tr.locale}</span>
            <span className="text-fg-subtle">/{tr.slug}</span>
            <Pill status={tr.status}>{statusLabel(tr.status)}</Pill>
          </div>
        ))}
      </div>
      <div className="mt-2 flex items-end gap-1.5">
        <Input label="" value={locale} onChange={setLocale} placeholder={t("pageEditor.localePlaceholder")} />
        <Button variant="secondary" onPress={create} isDisabled={!locale}>{t("pageEditor.addTranslation")}</Button>
      </div>
    </div>
  );
}

/** The page's taxonomy terms.
 *
 * Assignment has to live in the page editor: `cms_page_terms` links a term to a PAGE, so
 * the vocabulary screen can define terms but has no way to attach one: a taxonomy with no
 * assignment surface is a list of words.
 *
 * `setPageTerms` replaces the whole selection rather than adding and removing one at a
 * time, so the panel holds the selection and saves it as a unit. Two calls each patching
 * one end of it race into a state neither asked for.
 */
function PageTerms({ api, pageId, canEdit, onError }: { api: Api; pageId: string; canEdit: boolean; onError: (s: string) => void }) {
  const { t } = useI18n();
  const [taxa, setTaxa] = useState<Taxonomy[] | null>(null);
  const [terms, setTerms] = useState<Record<string, Term[]>>({});
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState(false);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        // Only the vocabularies that classify PAGES. The narrowing is the server's, so this
        // panel and `setPageTerms`' own guard cannot disagree about what applies here.
        const list = await api.listTaxonomies("page");
        if (!live) return;
        setTaxa(list);
        // In parallel, and alongside the page's own assignments. Awaiting one vocabulary at
        // a time made the panel's open cost N+1 serial round trips for data that has no
        // ordering dependency between the calls.
        const [trees, assigned] = await Promise.all([
          Promise.all(list.map(async (tx) => [tx.slug, flattenTerms(await api.getTermTree(tx.slug)).map((f) => f.term)] as const)),
          api.listPageTerms(pageId),
        ]);
        if (!live) return;
        setTerms(Object.fromEntries(trees));
        setSelected(new Set(assigned.map((t) => t.id)));
      } catch (e) {
        if (live) onError(errMsg(e));
      }
    })();
    return () => { live = false; };
  }, [api, pageId, onError]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const save = async () => {
    setBusy(true);
    try {
      await api.setPageTerms(pageId, [...selected]);
      setOk(true);
      setTimeout(() => setOk(false), 1200);
    } catch (e) { onError(errMsg(e)); } finally { setBusy(false); }
  };

  if (taxa === null) return <p className="text-fg-subtle">{t("common.loading")}</p>;
  // Not "none defined": the list is narrowed to the vocabularies that apply to PAGES, so a
  // site whose only vocabulary is media-only would read as having none, and send an editor
  // off to create a duplicate of the one it already has.
  if (taxa.length === 0) return <p className="text-fg-subtle">{t("terms.noVocabularies")}</p>;

  return (
    <div className="flex flex-col gap-4">
      {ok ? <Banner ok>{t("pageEditor.saved")}</Banner> : null}
      {taxa.map((tx) => (
        <div key={tx.id}>
          <Section>{tx.label}</Section>
          <div className="flex flex-col gap-1">
            {(terms[tx.slug] ?? []).length === 0 ? <span className="text-caption text-fg-subtle">{t("terms.noTerms")}</span> : null}
            {(terms[tx.slug] ?? []).map((term) => (
              <label key={term.id} className="flex items-center gap-2">
                {/* `setPageTerms` is editor-gated, so a reviewer got live checkboxes and a
                    Save button that 403s: the one new write surface that did not take
                    `canEdit`. */}
                <input type="checkbox" disabled={!canEdit} checked={selected.has(term.id)} onChange={() => toggle(term.id)} />
                <span className="text-sm text-fg">{term.label}</span>
              </label>
            ))}
          </div>
        </div>
      ))}
      {canEdit ? <Button size="sm" className="self-start" onPress={save} isDisabled={busy}>{busy ? t("common.saving") : t("terms.save")}</Button> : null}
    </div>
  );
}

function AuditLog({ api, pageId, onError }: { api: Api; pageId: string; onError: (s: string) => void }) {
  // `null` until answered: "No history yet." is a claim about the page, and it used to be
  // what the tab said while the fetch was still in flight (and after it failed).
  const { t } = useI18n();
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setFailed(false);
    api.listPageAudit(pageId)
      .then((r) => { if (live) setRows(r); })
      .catch((e) => { if (live) setFailed(true); onError(errMsg(e)); });
    return () => { live = false; };
  }, [api, pageId, onError, attempt]);
  return (
    <div>
      <Section>{t("revisions.auditTrail")}</Section>
      <div className="flex flex-col gap-2">
        {(rows ?? []).map((a) => (
          <div className={`${ROW} text-xs`} key={a.id}>
            <span className="rounded-full bg-surface-muted px-2 py-0.5 font-mono text-xs text-fg-muted">{a.action}</span>
            <span className="flex-1 truncate text-fg-subtle">{statusLabel(a.fromStatus)} → {statusLabel(a.toStatus)}</span>
            <span className="text-fg-subtle">{a.actor ?? t("revisions.system")}</span>
          </div>
        ))}
        {rows?.length === 0 ? <p className="text-fg-subtle">{t("revisions.empty")}</p> : null}
        {rows === null && !failed ? <p className="text-fg-subtle">{t("common.loading")}</p> : null}
        {rows === null && failed ? <LoadFailed onRetry={() => setAttempt((n) => n + 1)} /> : null}
      </div>
    </div>
  );
}

/** One filter bucket. A toggle rather than a link: pressing the active one clears the filter,
 * which is the gesture a chip bar teaches, and `aria-pressed` says so, since the tint alone
 * is invisible to a screen reader and marginal to anyone who cannot see it. */
function FilterChip({ active, onPress, children }: { active: boolean; onPress: () => void; children: ReactNode }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-pressed={active}
      className={`rounded-full px-3 py-1 text-compact ${active ? "bg-surface-muted font-medium text-fg" : "text-fg-muted hover:text-fg"}`}
      onPress={onPress}
    >
      {children}
    </Button>
  );
}

// --- media library (a top-level view: browse, upload, edit alt, delete) ---
const PAGE_SIZE = 60;
/** How long typing has to pause before the library is re-queried. Long enough that a typed
 * word is one request rather than five, short enough that it still reads as live. */
const SEARCH_DEBOUNCE_MS = 250;
/** What the header says about the count.
 *
 * Split out because the zero case is two different sentences: an empty LIBRARY, and a filter
 * that matched nothing. The header used to say "None yet" for both, which reads as "this CMS
 * has no media" while sixty files sit one cleared chip away. */
export function mediaCountLabel(phase: ListPhase, count: number, hasMore: boolean, narrowed: boolean): string {
  const i18n = getI18n();
  return listSummary(phase, count, { empty: narrowed ? i18n.t("common.noMatches") : i18n.t("common.noneYet"), forms: i18n.forms("media.count") }, hasMore);
}

/** The tag menu's "no filter" row. A menu item needs an id and `null` is not one, so the
 * clear option carries a sentinel, safe against a real term id, which is a uuid. */
const ALL_TAGS = "__all";

export function MediaLibrary({ api, onError }: { api: Api; onError: (s: string) => void }) {
  const { cms: { mediaTerms, mediaDownload, canEdit } } = useApp();
  const { t } = useI18n();
  // A deployment may turn either half of the toolbar off (`hideControls`, see `controls.ts`).
  // Hidden means not rendered, never "rendered and ignored": the state each one drives stays
  // at its default, so the grid is the whole library.
  const showSearch = controlShown("mediaSearch");
  const showFilters = controlShown("mediaFilters");
  const [selected, setSelected] = useState<Media | null>(null);
  const [busy, setBusy] = useState(false);
  // The file input the header's Upload button drives. It stays in the DOM (hidden) rather
  // than being created per click, so the picker's `change` handler is the ordinary React one.
  const fileInput = useRef<HTMLInputElement>(null);
  // The media source whose browser is open (`slots.mediaSources`), or `null`. Each source is an
  // action beside Upload and opens in a dialog of its own; an import closes it and reloads.
  const [source, setSource] = useState<MediaSource | null>(null);
  const call = useMemo(() => editorCall(api), [api]);
  // Trashed files. Deleting no longer removes the R2 object, so without this the bytes stay
  // publicly fetchable with no way to reach purgeMedia: the case a takedown request needs.
  const [trash, setTrash] = useState<Media[]>([]);
  const [showTrash, setShowTrash] = useState(false);
  // Order and type filter. Both are SERVER-side: the library is paged, and sorting or
  // filtering the page that arrived would sort or filter 60 of however many there are, which
  // is not sorting and not filtering.
  const [sort, setSort] = useState<MediaSort>("newest");
  const [kind, setKind] = useState<MediaKind | null>(null);
  // Two states for one search box. `query` is what the field shows and must update on every
  // keystroke; `search` is what the server is asked for, and lags it by `SEARCH_DEBOUNCE_MS`.
  // Without the split, either the field stutters or every letter is a round trip.
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);
  // Tags. The vocabularies are loaded ONCE here rather than in the detail modal: the filter
  // above the grid and the checkboxes inside a file both need the same list, and fetching it
  // per opened file would be a round trip on every click for data that changes on the terms
  // screen. `term` filters server-side like `kind`: it is a relation traversal, not a
  // client-side pass over the page that happened to arrive.
  const [term, setTerm] = useState<string | null>(null);
  const [taxa, setTaxa] = useState<Taxonomy[]>([]);
  const [terms, setTerms] = useState<Record<string, Term[]>>({});
  useEffect(() => {
    if (!mediaTerms) return;
    let live = true;
    (async () => {
      try {
        const list = await api.listTaxonomies("media");
        const trees = await Promise.all(list.map(async (tx) => [tx.slug, flattenTerms(await api.getTermTree(tx.slug)).map((f) => f.term)] as const));
        if (!live) return;
        setTaxa(list);
        setTerms(Object.fromEntries(trees));
      } catch {
        // Non-fatal, deliberately: tagging is one control on this screen, and a vocabulary
        // fetch that fails should cost the tag filter, not the media library.
        if (live) { setTaxa([]); setTerms({}); }
      }
    })();
    return () => { live = false; };
  }, [api, mediaTerms]);
  // Flattened for the filter menu, which is one list rather than a tree: a menu has no room
  // for indentation to read as hierarchy, so the vocabulary is spelled out per row instead.
  const taggable = taxa.flatMap((tx) => (terms[tx.slug] ?? []).map((x) => ({ id: x.id, label: x.label, group: tx.label })));
  /** Whether what is on screen is a NARROWING of the library rather than the library. */
  const narrowed = kind !== null || term !== null || search !== "";

  const fetchPage = useCallback(
    (offset: number, limit: number) =>
      api.listMedia({ limit, offset, sort, kind: kind ?? undefined, q: search || undefined, term: term ?? undefined }),
    // Changing any of them is a new query, and resets to page 0: appending a differently
    // ordered or narrowed page onto the one already on screen would interleave two
    // orderings, or show files the current filter excludes. The grid is KEPT while the new
    // page is in flight (a filter bar that blanks on every keystroke-pause is worse than one
    // that swaps), and a late answer to the previous filter is dropped rather than landing
    // over the current one, which the debounced search box made easy to hit.
    [api, sort, kind, search, term],
  );
  const list = usePagedList(fetchPage, PAGE_SIZE, onError, { keepRowsOnReset: true });
  const media = list.rows;
  const loadTrash = useCallback(() => {
    api.listTrash().then((r) => setTrash(r.media ?? [])).catch((e) => onError(errMsg(e)));
  }, [api, onError]);
  useEffect(() => { loadTrash(); }, [loadTrash]);

  const restore = async (id: string) => {
    try {
      await api.restoreMedia(id);
      loadTrash();
      list.reload();
    } catch (e) {
      onError(errMsg(e));
    }
  };
  const purge = async (id: string) => {
    if (!confirm(t("media.purgeConfirm"))) return;
    try {
      await api.purgeMedia(id);
      loadTrash();
    } catch (e) {
      onError(errMsg(e));
    }
  };

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    onError("");
    try {
      for (const f of Array.from(files)) await api.uploadMedia(f);
      list.reload(); // refresh from the top
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Hero lead={t("media.lead")} em={mediaCountLabel(list.phase, media.length, list.hasMore, narrowed)}>
        {/* A real `Button` driving a hidden input, not a `<label>` painted to look like one.
            The lookalike had to restate podoba's primary fill by hand, and once the mint
            wrapper was gone the two "primary" actions in this app were visibly different
            colours on the dark theme: `surface-inverted` (cream) here, `brand-primary`
            (mint) everywhere else. */}
        {/* Disabled for a session that may not author (`canEdit`, e.g. reviewer-only): the
            upload would 403 after the files were picked, which is the worst moment to learn it. */}
        <input ref={fileInput} type="file" multiple hidden disabled={busy || !canEdit} onChange={(e) => { upload(e.target.files); e.target.value = ""; }} />
        <Button className="shrink-0" isDisabled={busy || !canEdit} onPress={() => fileInput.current?.click()}>
          {busy ? t("media.uploading") : t("media.upload")}
        </Button>
        {/* One action per media source, beside Upload and under the same gate. Direct children
            of the header, as the upload button is, so a header slot that restyles or moves the
            editor's `Button`s (the GS upload hub) treats them alike. None by default. */}
        {mediaSourceActions(mediaSources, setSource, busy || !canEdit)}
      </Hero>
      <div className={WRAP}>
        {/* Order and type, above the grid rather than in the header: the header is the
            SCREEN's identity and its one primary action, and a row of controls in it would be
            the mint-pill mistake again: a second cluster competing with the artwork. They sit
            with the thing they act on. */}
        {showSearch || showFilters ? (
          <div className="mb-4 flex flex-wrap items-center gap-2">
            {/* Matches the filename AND the alt text: the only human description a media row
                carries, so searching for "logo" finds the file somebody described as one even
                when the upload was called `IMG_2831.png`. */}
            {showSearch ? (
              <SearchField
                aria-label={t("media.searchLabel")}
                placeholder={t("media.searchPlaceholder")}
                value={query}
                onChange={setQuery}
                className="w-[220px] shrink-0"
              />
            ) : null}
            {showFilters ? (
              <>
                {/* A menu, not podoba's `Select`: that is a form FIELD (a stacked visible label
                    over a trigger, sized and spaced for a form), and in a toolbar it would stand a
                    head taller than the chips beside it. A trigger showing the current order is the
                    toolbar shape, and it is the same RAC menu pattern underneath. */}
                <DropdownMenuTrigger>
                  <Button variant="secondary" size="sm" className="shrink-0 px-3 py-1 text-compact">
                    {t(MEDIA_SORT_KEYS[sort])}
                  </Button>
                  <DropdownMenu aria-label={t("media.sortLabel")} onAction={(k) => setSort(k as MediaSort)}>
                    {MEDIA_SORTS.map((v) => (
                      <DropdownMenuItem key={v} id={v}>{t(MEDIA_SORT_KEYS[v])}</DropdownMenuItem>
                    ))}
                  </DropdownMenu>
                </DropdownMenuTrigger>
                {/* A menu rather than chips, unlike `kind`: the buckets are a closed set of five that
                    fits on the row, where terms are however many an editor has authored. It sits
                    BESIDE the sort menu rather than after the chips, so the row groups by control
                    type (two triggers, then the chip bar) instead of trailing a seventh pill that
                    reads as another type bucket. Drawn only once a vocabulary HAS a term: a filter
                    offering nothing to filter by can only disappoint. */}
                {mediaTerms && taggable.length > 0 ? (
                  <DropdownMenuTrigger>
                    <Button variant="secondary" size="sm" className="shrink-0 px-3 py-1 text-compact">
                      {term ? (taggable.find((x) => x.id === term)?.label ?? t("media.tag")) : t("media.allTags")}
                    </Button>
                    <DropdownMenu aria-label={t("media.tagFilterLabel")} onAction={(k) => setTerm(k === ALL_TAGS ? null : String(k))}>
                      <DropdownMenuItem id={ALL_TAGS}>{t("media.allTags")}</DropdownMenuItem>
                      {/* Qualified by vocabulary here, where a flat menu gives hierarchy nowhere to
                          show; the trigger stays the bare term, which is what the row is filtered by. */}
                      {taggable.map((x) => (
                        <DropdownMenuItem key={x.id} id={x.id}>{x.group} · {x.label}</DropdownMenuItem>
                      ))}
                    </DropdownMenu>
                  </DropdownMenuTrigger>
                ) : null}
                {/* Buttons, not a second dropdown: five buckets is few enough to show, and a filter
                    you can see the state of without opening it is the point of a filter bar. "All"
                    is `null` rather than a sixth kind: the server's absent-means-everything, said
                    once, on the side that has the state. */}
                <div className="flex flex-wrap items-center gap-1">
                  <FilterChip active={kind === null} onPress={() => setKind(null)}>{t("media.kind.all")}</FilterChip>
                  {MEDIA_KINDS.map((k) => (
                    <FilterChip key={k} active={kind === k} onPress={() => setKind(kind === k ? null : k)}>
                      {t(MEDIA_KIND_KEYS[k])}
                    </FilterChip>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        ) : null}
        {list.phase === "failed" ? (
          <LoadFailed onRetry={list.reload} />
        ) : list.phase === "loading" && media.length === 0 ? (
          <p className="text-fg-subtle">{t("common.loading")}</p>
        ) : media.length === 0 ? (
          // "No media yet" is a claim about the LIBRARY, and this list is a narrowing of it.
          // Search, type and tag are all new, so this is a state the screen could not reach
          // before: typing "logo" or picking Documents on an image-only library told you the
          // CMS was empty and asked you to upload, when the answer was that the filter matched
          // nothing, and the way out is to clear it, not to upload a file.
          narrowed ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-fg-subtle">{t("media.noFilterMatches")}</p>
              <Button variant="secondary" size="sm" onPress={() => { setQuery(""); setSearch(""); setKind(null); setTerm(null); }}>{t("media.clearFilters")}</Button>
            </div>
          ) : (
            <MediaLibraryEmpty title={t("media.emptyTitle")} description={t("media.emptyDescription")} />
          )
        ) : (
          // The grid is a slot (`slots.mediaGrid`, see `media-grid.tsx`): the editor decides
          // what a tile SAYS and what opening it does, the slot decides how it looks.
          <MediaGrid label={t("media.gridLabel")} tiles={media.map((m) => mediaTile(api, m, selected?.id === m.id, () => setSelected(m)))} />
        )}
        {list.hasMore ? (
          <div className="mt-3.5 text-center">
            <Button variant="secondary" size="sm" isDisabled={list.loading} onPress={list.loadMore}>{t("common.loadMore")}</Button>
          </div>
        ) : null}
        {trash.length > 0 ? (
          <div className="mt-6 border-t border-border pt-4">
            <button type="button" className="text-small text-fg-muted underline" onClick={() => setShowTrash((v) => !v)}>
              {t(showTrash ? "media.trash.hide" : "media.trash.show", { count: getI18n().number(trash.length) })}
            </button>
            {showTrash ? (
              <>
                <p className="mt-2 text-small text-fg-subtle">{t("media.trash.help")}</p>
                <div className="mt-2.5 flex flex-col gap-1.5">
                  {trash.map((m) => (
                    <div key={m.id} className="flex items-center gap-2.5 rounded-lg border border-border bg-surface-muted px-3 py-2">
                      <span className="flex-1 truncate text-small text-fg-muted">{m.file?.filename ?? m.id}</span>
                      <Button variant="secondary" size="sm" onPress={() => restore(m.id)}>{t("media.restore")}</Button>
                      <Button variant="secondary" size="sm" onPress={() => purge(m.id)}>{t("media.deletePermanently")}</Button>
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        ) : null}
        {selected ? (
          <MediaDetail
            api={api}
            media={selected}
            taxa={mediaTerms ? taxa : []}
            terms={terms}
            canEdit={canEdit}
            canDownload={mediaDownload}
            onClose={() => setSelected(null)}
            // Patched in place, except under a SEARCH: it matches the alt text too, so the edit
            // can move the file out of (or into) what is on screen. Same rule as tags below.
            onSaved={(m) => { setSelected(m); if (search) list.reload(); else list.patch((prev) => prev.map((x) => (x.id === m.id ? m : x))); }}
            onDeleted={(id) => { setSelected(null); list.patch((prev) => prev.filter((x) => x.id !== id)); loadTrash(); }}
            // Only while a tag filter is on, and only then: retagging the open file can move
            // it out of (or into) the current narrowing, so leaving the grid alone would show
            // a file the filter excludes. Unfiltered, nothing on screen changed.
            onTermsSaved={() => { if (term) list.reload(); }}
            onError={onError}
          />
        ) : null}
        {source ? (
          <MediaSourceDialog
            source={source}
            call={call}
            onClose={() => setSource(null)}
            onImported={libraryImported({ close: () => setSource(null), reload: list.reload })}
          />
        ) : null}
      </div>
    </>
  );
}

function MediaDetail({ api, media, taxa, terms, canEdit, canDownload, onClose, onSaved, onDeleted, onTermsSaved, onError }: { api: Api; media: Media; taxa: Taxonomy[]; terms: Record<string, Term[]>; canEdit: boolean; canDownload: boolean; onClose: () => void; onSaved: (m: Media) => void; onDeleted: (id: string) => void; onTermsSaved: () => void; onError: (s: string) => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const [alt, setAlt] = useState(media.alt ?? "");
  const [busy, setBusy] = useState(false);
  useEffect(() => setAlt(media.alt ?? ""), [media]);
  const url = api.resolve(`/media/${media.file.key}`);

  const save = async () => {
    setBusy(true);
    try {
      onSaved(await api.updateMedia(media.id, alt || null));
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  /** Open the file at full size in a new tab.
   *
   * Worth having even though the image is already on screen: the inline render is capped at
   * 340px, and a banner is wide and short: scaled to fit that box it is unreadable, which
   * is the whole reason you would open the library to look at one. For a PDF or a video the
   * panel shows only the file extension, so this is the ONLY way to see the thing at all.
   *
   * A plain `window.open` on a click: no url to mint, so there is nothing async to survive a
   * popup blocker, and `opener` is severed rather than passing `noopener` as a feature
   * string, since that form returns null by spec, which is how the page-preview button was
   * briefly broken. */
  const preview = () => {
    // `noopener` here, rather than severing `opener` after the fact: that feature string
    // makes `window.open` return null by spec, which matters only when the handle is needed
    // afterwards (the page-preview button navigates the tab it opened, and passing it there
    // silently broke the whole flow). Nothing is done with this window, so the simplest form
    // is also the correct one.
    window.open(url, "_blank", "noopener");
  };

  /** Download the file under the name it was uploaded with.
   *
   * `/media/<key>` serves inline and would save under the opaque storage key, so this mints
   * the signed attachment url instead. Driven through a temporary anchor rather than
   * `location.href`: the response is a download, so assigning location works only as long as
   * the server really does send `Content-Disposition: attachment`. If it ever did not, the
   * editor would navigate away from itself and lose whatever was on screen. */
  const download = async () => {
    setBusy(true);
    try {
      const signed = await api.signMediaDownload(media.id);
      const a = document.createElement("a");
      a.href = api.resolve(signed.url);
      a.rel = "noreferrer";
      // `target` is what actually guarantees the editor is never navigated away, and it is
      // needed because the two softer guards BOTH fail on the same row. `file.filename` is
      // optional: `createMedia` stores whatever ref it was given, and the media backfill
      // writes `filename: null` for rows that had none, and with no filename
      // `signDownload` omits `fn`, so `/files/download` sends no `content-disposition` at
      // all. The `download` attribute would be the remaining guard, and it is ignored
      // cross-origin per spec, which is exactly the standalone-editor topology `CORS_ORIGINS`
      // exists for. Without this the click replaces the editor tab with the raw file.
      a.target = "_blank";
      // A fallback name, so a row with no filename saves as something openable rather than
      // as `download` with no extension.
      a.download = media.file.filename ?? fallbackFilename(media);
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const del = async () => {
    if (!confirm(t("media.trashConfirm"))) return;
    setBusy(true);
    try {
      await api.deleteMedia(media.id);
      onDeleted(media.id);
    } catch (e) {
      onError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  // The frame is a slot (`slots.mediaDetail`, see `media-detail.tsx`); what goes in it stays
  // here, in three named parts, so a theme arranges them without re-implementing any of them.
  return (
    <MediaDetailFrame
      onClose={onClose}
      closeLabel={t("common.close")}
      title={rich(t("media.detailTitle", { filename: media.file.filename ?? "" }), { dim: (s) => <Dim>{s}</Dim> })}
      preview={isImage(media) ? (
        <img className="mx-auto mb-3.5 block max-h-[340px] max-w-full rounded-lg bg-surface-muted object-contain" src={url} alt={media.alt ?? ""} />
      ) : (
        <div className="mb-3.5 flex h-[200px] items-center justify-center rounded-lg bg-surface-muted font-mono text-fg-subtle">{ext(media)}</div>
      )}
      details={<>
      <div className="mb-4">
        <Input label={t("media.altLabel")} value={alt} onChange={setAlt} placeholder={t("media.altPlaceholder")} />
      </div>
      <KV>
        <span>{t("media.type")}</span>
        <span>{media.file.contentType ?? "–"}</span>
        <span>{t("media.size")}</span>
        <span>{fmtBytes(media.file.size)}</span>
        <span>{t("media.uploaded")}</span>
        <span>{media.file.uploadedAt ? i18n.dateTime(media.file.uploadedAt) : (media.createdAt ?? "–")}</span>
        <span>{t("media.url")}</span>
        <span className="break-all">
          <a className="underline underline-offset-2" href={url} target="_blank" rel="noreferrer">/media/{media.file.key}</a>
        </span>
      </KV>
      {taxa.length > 0 ? <MediaTerms api={api} mediaId={media.id} taxa={taxa} terms={terms} canEdit={canEdit} onSaved={onTermsSaved} onError={onError} /> : null}
      </>}
      actions={
      <div className="mt-3.5 flex items-center gap-2">
        <Button onPress={save} isDisabled={busy || alt === (media.alt ?? "")}>{t("common.save")}</Button>
        <Button variant="secondary" size="sm" onPress={preview}>{t("media.preview")}</Button>
        {canDownload ? <Button variant="secondary" size="sm" onPress={download} isDisabled={busy}>{t("media.download")}</Button> : null}
        <Button variant="secondary" size="sm" onPress={() => navigator.clipboard?.writeText(url)}>{t("media.copyUrl")}</Button>
        <span className="flex-1" />
        <Button variant="ghost" className="text-danger" onPress={del} isDisabled={busy}>{t("common.delete")}</Button>
        <Button variant="ghost" onPress={onClose}>{t("common.close")}</Button>
      </div>
      }
    />
  );
}

/** A file's taxonomy terms, inside the detail modal.
 *
 * The vocabularies arrive as props: the library loaded them once for its filter, and this
 * panel opens and closes per file. Only the ASSIGNMENTS are fetched here, because they are
 * the part that is per-file.
 *
 * Saved as a set, like `setPageTerms`: the panel holds the whole selection, and two calls
 * each patching one end of it race into a state neither asked for.
 */
function MediaTerms({ api, mediaId, taxa, terms, canEdit, onSaved, onError }: { api: Api; mediaId: string; taxa: Taxonomy[]; terms: Record<string, Term[]>; canEdit: boolean; onSaved: () => void; onError: (s: string) => void }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState(false);

  useEffect(() => {
    let live = true;
    setSelected(null);
    api
      .listMediaTerms(mediaId)
      .then((rows) => { if (live) setSelected(new Set(rows.map((x) => x.id))); })
      .catch((e) => { if (live) { setSelected(new Set()); onError(errMsg(e)); } });
    return () => { live = false; };
  }, [api, mediaId, onError]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev ?? []);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const save = async () => {
    setBusy(true);
    try {
      await api.setMediaTerms(mediaId, [...(selected ?? [])]);
      setOk(true);
      setTimeout(() => setOk(false), 1200);
      onSaved();
    } catch (e) { onError(errMsg(e)); } finally { setBusy(false); }
  };

  // Until the assignments arrive the checkboxes would all read unchecked, and a save from
  // that state would silently clear every tag the file has.
  if (selected === null) return <div className="mt-4 border-t border-border pt-3.5 text-small text-fg-subtle">{t("media.loadingTags")}</div>;

  return (
    <div className="mt-4 border-t border-border pt-3.5">
      <Section>{t("media.tags")}</Section>
      {ok ? <Banner ok>{t("media.saved")}</Banner> : null}
      <div className="flex flex-col gap-2.5">
        {taxa.map((tx) => {
          const list = terms[tx.slug] ?? [];
          return (
            <div key={tx.id}>
              <div className="mb-1 text-caption text-fg-subtle">{tx.label}</div>
              {list.length === 0 ? (
                <span className="text-caption text-fg-subtle">{t("media.noTerms")}</span>
              ) : (
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {list.map((term) => (
                    <label key={term.id} className="flex items-center gap-2">
                      {/* `setMediaTerms` is editor-gated, so without this a reviewer gets live
                          checkboxes and a Save that 403s, the same gap `PageTerms` closed. */}
                      <input type="checkbox" disabled={!canEdit} checked={selected.has(term.id)} onChange={() => toggle(term.id)} />
                      <span className="text-sm text-fg">{term.label}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {canEdit ? <Button size="sm" variant="secondary" className="mt-2.5 self-start" onPress={save} isDisabled={busy}>{busy ? t("common.saving") : t("media.saveTags")}</Button> : null}
    </div>
  );
}

// --- users management (admin) ------------------------------------------------

interface UserRow {
  username: string;
  email?: string | null;
  roles?: string[] | string;
  active?: boolean | number | null;
  createdAt?: number | null;
}

function rolesOf(u: UserRow): string[] {
  const r = u.roles;
  if (Array.isArray(r)) return r.filter((x): x is string => typeof x === "string");
  if (typeof r === "string") { try { const j = JSON.parse(r); return Array.isArray(j) ? j : []; } catch { return []; } }
  return [];
}

/** Page size for the users list. It used to be one call with `limit: 200` and no way past
 * it, so the 201st account was unreachable from the editor and the header said "200
 * accounts" as though that were all of them. */
const USERS_PAGE_SIZE = 200;

export function UsersView({ api, me, onError }: { api: Api; me: Me | null; onError: (s: string) => void }) {
  const i18n = useI18n();
  const { t } = i18n;
  const [inviting, setInviting] = useState(false);
  // `?intent=create` opens Invite on arrival (the screen is admin-only already).
  useIntent(["create"], () => setInviting(true));
  const [busy, setBusy] = useState<string>("");

  const fetchPage = useCallback(
    (offset: number, limit: number) => api.call<UserRow[]>("listUsers", { limit, offset }),
    [api],
  );
  const list = usePagedList(fetchPage, USERS_PAGE_SIZE, onError);
  const users = list.rows;
  const refresh = list.reload;

  const setRoles = async (u: UserRow, roles: string[]) => {
    setBusy(u.username);
    try { await api.call("setUserRoles", { username: u.username, roles }); refresh(); }
    catch (e) { onError(errMsg(e)); }
    finally { setBusy(""); }
  };
  const setActive = async (u: UserRow, active: boolean) => {
    setBusy(u.username);
    try { await api.call("setUserActive", { username: u.username, active }); refresh(); }
    catch (e) { onError(errMsg(e)); }
    finally { setBusy(""); }
  };
  const del = async (u: UserRow) => {
    if (!confirm(t("users.deleteConfirm", { username: u.username }))) return;
    setBusy(u.username);
    try { await api.call("deleteUser", { username: u.username }); refresh(); }
    catch (e) { onError(errMsg(e)); }
    finally { setBusy(""); }
  };

  const isActive = (u: UserRow) => (u.active === undefined || u.active === null ? true : Boolean(Number(u.active)));
  const isMe = (u: UserRow) => me?.userId === u.username;
  // Rows are not pressable: a user has no detail screen, the row's controls ARE the editing.
  const userColumns: TableColumn<UserRow>[] = [
    {
      key: "user",
      header: t("table.user"),
      render: (u) => (
        <div className="flex min-w-[200px] flex-col gap-0.5">
          <span className="font-semibold">{u.username}{isMe(u) ? <span className="ml-1.5 font-normal text-fg-subtle">{t("users.you")}</span> : null}</span>
          {u.email && u.email !== u.username ? <span className="text-xs text-fg-subtle">{u.email}</span> : null}
          {u.createdAt ? <span className="text-[11px] text-fg-subtle">{t("users.joined", { date: i18n.date(Number(u.createdAt)) })}</span> : null}
        </div>
      ),
    },
    { key: "roles", header: t("table.roles"), render: (u) => <RolesInput value={rolesOf(u)} disabled={busy === u.username} onSave={(next) => setRoles(u, next)} /> },
    { key: "status", header: t("table.status"), render: (u) => <Pill status={isActive(u) ? "active" : "inactive"}>{isActive(u) ? t("users.active") : t("users.inactive")}</Pill> },
    {
      key: "actions",
      header: <span className="sr-only">{t("table.actions")}</span>,
      align: "right",
      render: (u) => (
        <div className="flex justify-end gap-1">
          <Button variant="ghost" size="sm" isDisabled={busy === u.username || isMe(u)} onPress={() => setActive(u, !isActive(u))}>{isActive(u) ? t("users.deactivate") : t("users.activate")}</Button>
          <Button variant="ghost" size="sm" className="text-danger" isDisabled={busy === u.username || isMe(u)} onPress={() => del(u)}>{t("common.delete")}</Button>
        </div>
      ),
    },
  ];

  return (
    <>
      <Hero lead={t("users.lead")} em={listSummary(list.phase, users.length, { empty: t("common.noneYet"), forms: i18n.forms("users.count") }, list.hasMore)}>
        <Button className="shrink-0" onPress={() => setInviting(true)}>{t("users.invite")}</Button>
      </Hero>
      <div className={WRAP}>
        <div className="flex flex-col gap-2">
          {users.length > 0 ? <Table columns={userColumns} data={users} getRowKey={(u) => u.username} aria-label={t("users.lead")} /> : null}
          {list.phase === "ready" && users.length === 0 ? <p className="text-fg-subtle">{t("users.empty")}</p> : null}
          {list.phase === "loading" ? <p className="text-fg-subtle">{t("common.loading")}</p> : null}
          {list.phase === "failed" ? <LoadFailed onRetry={list.reload} /> : null}
        </div>
        {list.hasMore ? (
          <div className="mt-3.5 text-center">
            <Button variant="secondary" size="sm" isDisabled={list.loading} onPress={list.loadMore}>{t("common.loadMore")}</Button>
          </div>
        ) : null}
      </div>
      {inviting ? <InviteUser api={api} onClose={() => setInviting(false)} onInvited={() => { setInviting(false); refresh(); }} /> : null}
    </>
  );
}

function RolesInput({ value, disabled, onSave }: { value: string[]; disabled: boolean; onSave: (roles: string[]) => void }) {
  const { t } = useI18n();
  const [text, setText] = useState(value.join(", "));
  const [editing, setEditing] = useState(false);
  useEffect(() => { setText(value.join(", ")); }, [value]);
  const commit = () => {
    setEditing(false);
    const next = text.split(",").map((s) => s.trim()).filter(Boolean);
    if (next.length === 0) { setText(value.join(", ")); return; }
    if (next.length === value.length && next.every((r, i) => r === value[i])) return;
    onSave(next);
  };
  if (editing) {
    return (
      <input
        autoFocus
        className="h-10 w-[220px] rounded-lg border border-border bg-surface-card px-4 text-sm text-fg outline-none focus:border-brand-green"
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") { setText(value.join(", ")); setEditing(false); } }}
      />
    );
  }
  return (
    // A button, so the roles can be edited from the keyboard: this was a `<span onClick>`, and
    // the only way to change someone's roles was to click on the pills.
    <button type="button" className="flex cursor-pointer flex-wrap gap-1 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring" disabled={disabled} onClick={() => setEditing(true)} title={t("users.clickToEdit")}>
      {value.length === 0 ? <Pill>{t("users.noRoles")}</Pill> : value.map((r) => <Pill key={r} status={r === "admin" ? "published" : undefined}>{r}</Pill>)}
    </button>
  );
}

function InviteUser({ api, onClose, onInvited }: { api: Api; onClose: () => void; onInvited: () => void }) {
  const { t } = useI18n();
  const [email, setEmail] = useState("");
  const [roles, setRoles] = useState("editor");
  const [busy, setBusy] = useState(false);
  // The error belongs to THIS form (a taken address, a bad role), so it is shown in the dialog
  // beside the fields it is about, not in the page banner behind the overlay.
  const [error, setError] = useState("");
  const invite = async () => {
    // A second Enter or click while the first request is in flight would invite twice.
    if (busy || !email.trim()) return;
    setBusy(true);
    setError("");
    try {
      const rs = roles.split(",").map((s) => s.trim()).filter(Boolean);
      await api.call("inviteUser", { email: email.trim(), roles: rs });
      onInvited();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      onClose={onClose}
      title={rich(t("invite.title"), { dim: (s) => <Dim>{s}</Dim> })}
      description={t("invite.description")}
    >
      {/* A real form, so Enter in either field submits. */}
      {/* `noValidate`: without it the browser's constraint validation still runs on submit for
          `type="email"`, and React Aria suppresses its bubble, so "foo" would silently not
          send. The server checks the address and its refusal shows here, in the editor's
          language. `validationBehavior="aria"` keeps the browser's own message out of the field. */}
      <form noValidate className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void invite(); }}>
        {/* Read-only while sending (see CreatePage). */}
        <Input label={t("invite.email")} type="email" autoFocus isRequired validationBehavior="aria" isReadOnly={busy} value={email} onChange={setEmail} placeholder={t("invite.emailPlaceholder")} />
        <Input label={t("invite.roles")} isReadOnly={busy} value={roles} onChange={setRoles} placeholder="editor" />
        {error ? <p role="alert" className="text-small text-danger">{error}</p> : null}
        <div className="mt-2 flex justify-end gap-2">
          <Button variant="ghost" onPress={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" isPending={busy} isDisabled={!email.trim()}>{busy ? t("invite.sending") : t("invite.send")}</Button>
        </div>
      </form>
    </Modal>
  );
}

/** Page keys the server's `contentHash` leaves out (`status`, `translations`), plus
 * `updatedAt`, a timestamp rather than content. Everything else in the fresh page is compared. */
const UNHASHED_PAGE_KEYS = new Set(["status", "translations", "updatedAt"]);

/** Does the server's current preview hold exactly what this screen holds, for every value its
 * `contentHash` covers? Driven by the FRESH side's keys, so nothing the hash includes can go
 * unchecked: a key this screen lacks reads as null and fails unless the server's is null too.
 * Regions must match in name, order and count, and every property of every fresh block must
 * equal the screen's. JSON key order does not matter. Exported for tests. */
export function matchesScreen(fresh: AssembledPage, screenPage: Record<string, unknown>, screenRegions: Record<string, RenderedBlock[]>): boolean {
  const stable = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])])) : (v ?? null);
  const eq = (a: unknown, b: unknown) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
  for (const [k, v] of Object.entries(fresh.page as unknown as Record<string, unknown>)) {
    if (!UNHASHED_PAGE_KEYS.has(k) && !eq(v, screenPage[k])) return false;
  }
  const names = new Set([...Object.keys(fresh.regions), ...Object.keys(screenRegions)]);
  for (const name of names) {
    const a = fresh.regions[name] ?? [];
    const b = screenRegions[name] ?? [];
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const fb = a[i] as unknown as Record<string, unknown>;
      const sb = b[i] as unknown as Record<string, unknown>;
      for (const [k, v] of Object.entries(fb)) if (!eq(v, sb[k])) return false;
    }
  }
  return true;
}

// --- settings ----------------------------------------------------------------

export function SettingsView({ api, cfg, me, onSignOut, onError }: { api: Api; cfg: Config; me: Me | null; onSignOut: () => void; onError: (s: string) => void }) {
  const { t } = useI18n();
  return (
    <>
      <Hero lead={t("settings.lead")} em={me?.userId ?? t("settings.yourAccount")} />
      <div className={`${WRAP} grid grid-cols-2 gap-5 max-[820px]:grid-cols-1`}>
        <MyAccountCard api={api} me={me} onError={onError} onSignOut={onSignOut} />
        <AboutCard cfg={cfg} me={me} />
      </div>
    </>
  );
}

/** What Settings' account card draws, from the deployment's declared `account` capability.
 * Nothing account-specific until the probe has answered (`ready`); the provider link only
 * for an http(s) URL, whatever the server sent. Exported for tests. */
export function accountForms(account: AccountCapabilities, ready: boolean): {
  showEmail: boolean;
  showPassword: boolean;
  managedBy?: { name: string };
  managedUrl?: string;
} {
  if (!ready) return { showEmail: false, showPassword: false };
  const url = account.managedBy?.url;
  return {
    showEmail: account.changeEmail,
    showPassword: account.changePassword,
    managedBy: account.managedBy ? { name: account.managedBy.name } : undefined,
    managedUrl: url && /^https?:\/\//i.test(url) ? url : undefined,
  };
}

function MyAccountCard({ api, me, onError, onSignOut }: { api: Api; me: Me | null; onError: (s: string) => void; onSignOut: () => void }) {
  const { t } = useI18n();
  // Which forms the deployment offers (`createCmsHandlers({ account })`). Neither is drawn
  // until the probe answers: a provider-only deployment refuses both, and showing them for a
  // moment and then taking them away is worse than a beat of nothing.
  const { cms: { account }, cmsReady, adoptToken } = useApp();
  const { showEmail, showPassword, managedBy, managedUrl } = accountForms(account, cmsReady);
  const [email, setEmail] = useState("");
  const [emailPw, setEmailPw] = useState("");
  const [pwCurrent, setPwCurrent] = useState("");
  const [pwNew, setPwNew] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const flash = (m: string) => { setMsg(m); setTimeout(() => setMsg(""), 1800); };

  const saveEmail = async () => {
    setBusy(true);
    // The address is the password-reset channel, so moving it needs the current password on an
    // account that has one (empty for a passwordless account, which the server accepts).
    try { await api.call("changeEmail", { email, currentPassword: emailPw }); setEmail(""); setEmailPw(""); flash(t("settings.emailUpdated")); }
    catch (e) { onError(errMsg(e)); }
    finally { setBusy(false); }
  };
  /**
   * Sets a password as well as changes one.
   *
   * An account created by an invite or a magic link has NO password, so "Current password"
   * is a field it can never fill, and the form used to hold the button disabled until
   * something was typed into it, then report that whatever was typed was "incorrect".
   * Setting a password after signing in with a link was, in other words, impossible from
   * here; the only route was the password-RESET page, which is named for a problem the user
   * does not have and which nothing in this screen mentioned.
   *
   * `changePassword` now fills an empty slot from the session and still requires the current
   * password to REPLACE a real one (see its handler docs for why that line is drawn there),
   * so the same form serves both: the field is simply left empty by whoever has nothing to
   * put in it. The server says which case it was, so the confirmation can too.
   */
  const savePassword = async () => {
    setBusy(true);
    try {
      const res = await api.call<{ firstPassword?: boolean; token?: string }>("changePassword", { currentPassword: pwCurrent, newPassword: pwNew });
      setPwCurrent(""); setPwNew("");
      // The change retired this session too; carry on with the one the server just minted.
      if (res?.token) adoptToken(res.token);
      flash(res?.firstPassword ? t("settings.passwordSet") : t("settings.passwordUpdated"));
    }
    catch (e) { onError(errMsg(e)); }
    finally { setBusy(false); }
  };

  return (
    <Card>
      <Section>{t("settings.myAccount")}</Section>
      {msg ? <Banner ok>{msg}</Banner> : null}
      <KV className="mb-4">
        <span>{t("settings.username")}</span><span>{me?.userId ?? "–"}</span>
        <span>{t("settings.roles")}</span><span>{(me?.roles ?? []).join(", ") || "–"}</span>
      </KV>
      {managedBy ? (
        <p className="mb-4 text-small text-fg-muted">
          {t("settings.managedBy", { name: managedBy.name })}
          {managedUrl ? (
            <>
              {" "}
              <a className="text-fg underline underline-offset-2 hover:text-brand-green" href={managedUrl} target="_blank" rel="noopener noreferrer">
                {t("settings.manageAccount", { name: managedBy.name })}
              </a>
            </>
          ) : null}
        </p>
      ) : null}
      <div className="flex flex-col gap-4">
        {showEmail ? (
          <>
            <Input label={t("settings.changeEmail")} type="email" value={email} onChange={setEmail} placeholder={t("settings.emailPlaceholder")} />
            <Input
              label={t("settings.currentPassword")}
              description={t("settings.emailPasswordHelp")}
              type="password"
              value={emailPw}
              onChange={setEmailPw}
              autoComplete="current-password"
            />
            <Button className="w-full" onPress={saveEmail} isDisabled={busy || !email}>{t("settings.saveEmail")}</Button>
          </>
        ) : null}
        {showPassword ? (
          <>
            <Input
              label={t("settings.currentPassword")}
              description={t("settings.currentPasswordHelp")}
              type="password"
              value={pwCurrent}
              onChange={setPwCurrent}
              autoComplete="current-password"
            />
            <Input label={t("settings.newPassword")} type="password" value={pwNew} onChange={setPwNew} autoComplete="new-password" />
            {/* Enabled on the NEW password alone. Requiring the current one here is what made
                the form unusable for the accounts that need it most; the server still requires
                it wherever there is one to require. "Save" rather than "Change", because for
                half the people reading this there is nothing yet to change. */}
            <Button className="w-full" onPress={savePassword} isDisabled={busy || pwNew.length < 8}>{t("settings.savePassword")}</Button>
          </>
        ) : null}
        <Button variant="ghost" className="mt-2 w-full text-danger" onPress={onSignOut}>{t("settings.signOut")}</Button>
      </div>
    </Card>
  );
}

function AboutCard({ cfg, me }: { cfg: Config; me: Me | null }) {
  const { t } = useI18n();
  return (
    <Card>
      <Section>{t("settings.about")}</Section>
      <KV>
        <span>{t("settings.tenant")}</span><span>{cfg.tenant || "main"}</span>
        <span>{t("settings.api")}</span><span className="break-all">{cfg.baseUrl}</span>
        <span>{t("settings.signedInAs")}</span><span>{me?.userId ?? "–"}</span>
        <span>{t("settings.editor")}</span><span>pramen · cms-editor</span>
      </KV>
    </Card>
  );
}

// --- helpers ---

/** One media row as the grid slot sees it (`MediaTile` in `slots.ts`). Exported for the test
 * that pins what a theme's grid is handed. */
export function mediaTile(api: Pick<Api, "resolve">, m: Media, selected: boolean, onOpen: () => void): MediaTile {
  return {
    id: m.id,
    filename: m.file.filename ?? m.id,
    size: m.file.size,
    sizeLabel: fmtBytes(m.file.size),
    ext: ext(m),
    contentType: m.file.contentType,
    src: isImage(m) ? api.resolve(`/media/${m.file.key}`) : null,
    alt: m.alt ?? "",
    selected,
    onOpen,
  };
}

function isImage(m: Media): boolean {
  return (m.file.contentType ?? "").startsWith("image/");
}
function ext(m: Media): string {
  const fromType = (m.file.contentType ?? "").split("/")[1];
  const fromName = m.file.filename?.split(".").pop();
  return (fromName ?? fromType ?? "file").slice(0, 5).toUpperCase();
}
/** A save-as name for a row that has no `filename`.
 *
 * Not cosmetic: such rows exist (`createMedia` stores whatever ref it is handed, and the
 * media backfill writes `filename: null` for the ones that had none), and without a name the
 * browser saves the file as `download`, with no extension and nothing to identify it by. The
 * media id keeps it traceable back to the library; the extension comes from the stored
 * content type, which is the only thing left that says what the bytes are. */
export function fallbackFilename(m: Media): string {
  const sub = (m.file.contentType ?? "").split("/")[1]?.split("+")[0];
  // Alphanumerics only. An extension needs nothing else, and the content type is
  // caller-supplied: allowing `.` and `-` let `image/../../etc/passwd` through as the
  // "extension" `..`, producing `m-1...`. Anything that is not a plain extension is dropped
  // whole rather than sanitized halfway.
  const safe = sub && /^[a-z0-9]{1,8}$/i.test(sub) ? `.${sub.toLowerCase()}` : "";
  return `${m.id}${safe}`;
}

function fmtBytes(n?: number): string {
  if (!n || n <= 0) return "–";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  // The one decimal in the locale's own separator ("1.5 MB" / "1,5 MB"); whole numbers stay
  // ungrouped, since they are all below 1024.
  const i18n = getI18n();
  const decimal = new Intl.NumberFormat(i18n.tag ?? i18n.locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return `${v < 10 && i > 0 ? decimal.format(v) : Math.round(v)} ${u[i]}`;
}

export function errMsg(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return e instanceof Error ? e.message : String(e);
}
/** Strip HTML tags + decode the few entities the WYSIWYG emits, for a clean text preview,
 * so a collapsed rich_text block reads "Test Toakdopwad" instead of "<b>Test</b>&nbsp;…". */
function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}
/** Readable text for one field value, whatever shape it is. A `richtext` field is a
 * document tree, so the first non-empty STRING is no longer enough: a block whose only
 * field is prose would read "empty". Legacy HTML strings still pass through `plainText`. */
function fieldText(v: FieldValue): string {
  if (typeof v === "string") return plainText(v);
  if (isRichTextDoc(v)) return richTextToPlainText(v).replace(/\s+/g, " ").trim();
  return "";
}
/** One-line preview for a collapsed block: the first field with readable text in it. */
function blockPreview(fields: FieldValues): string {
  let text = "";
  for (const v of Object.values(fields)) {
    text = fieldText(v);
    if (text) break;
  }
  if (!text) return "";
  return text.length > 90 ? text.slice(0, 90) + "…" : text;
}
function reorderMove(blocks: RenderedBlock[], region: string, i: number, d: number, reorder: (region: string, order: string[]) => void) {
  const j = i + d;
  if (j < 0 || j >= blocks.length) return;
  const ids = blocks.map((b) => b.id);
  [ids[i], ids[j]] = [ids[j], ids[i]];
  reorder(region, ids);
}
