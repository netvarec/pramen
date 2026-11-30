// One content type's page list (`/types/:slug`). The pooled list at `/` is what a
// single-type deployment wants; the moment a deployment declares two (pages AND articles,
// say) that list stops being a list of anything in particular: same column, same rows,
// nothing to tell a landing page from a news item. This route is that list scoped to one
// type, and `_layout` gives each type a tab pointing at it.

import { createPage, useNavigate, useRoute, useRouter, useSearchParams } from "@buzola/router";
import { TypeOverview } from "../type-overview";
import { Button } from "@podoba/react";
import { useEffect } from "react";
import { useApp } from "../app-context";
import { searchWithoutIntent, withIntent } from "../intents";
import { WRAP } from "../chrome";
import { ListHeader, Notice, PAGE_STATUS_TABS, PageList, pagesHidden, TypeTabs } from "../components";
import type { PageStatusFilter } from "../slots";
import { useI18n } from "../i18n";
import { overviewIntentTarget, SECTION_PARAM, sectionsOf, sectionTabKey } from "../type-sections";
import { AdminScreen } from "./admin-page";

/** The status filters an overview may link to: the list's own tabs but "All", in their order,
 * so a tab added there reaches the overview too. */
const STATUS_FILTERS: PageStatusFilter[] = PAGE_STATUS_TABS.flatMap((tab) => (tab.key === "all" ? [] : [tab.key]));

export default createPage()
  .params({ slug: "string" })
  .route("/types/:slug")
  .render(function ContentTypeRoute({ params }) {
    const { contentTypes, contentTypesFailed, refreshContentTypes, api, setError, adminPages, adminPagesReady, cms, cmsReady } = useApp();
    const navigate = useNavigate();
    const router = useRouter();
    const { pathname } = useRoute();
    const search = useSearchParams<Record<string, string | string[]>>();
    // See the overview branch below: an intent on the overview's bare address moves to the list.
    // Built from `location`, so every other parameter keeps its place.
    const intentAway = TypeOverview !== null && search.intent !== undefined && typeof window !== "undefined" ? overviewIntentTarget(window.location.search) : null;
    useEffect(() => {
      if (intentAway !== null) router.navigate(`${pathname}${intentAway}${typeof window === "undefined" ? "" : window.location.hash}`, { replace: true });
    }, [intentAway, pathname]); // eslint-disable-line react-hooks/exhaustive-deps
    const sectionParam = typeof search[SECTION_PARAM] === "string" ? search[SECTION_PARAM] : null;
    // A `?section=` that names none of this type's sections (stale, renamed, not this caller's)
    // falls back to the list below, and the list accepts `create` too: a link that asked for a
    // section's form would open New page instead. So its intent is dropped, not handed on.
    const staleSectionIntent =
      search.intent !== undefined && sectionParam !== null && adminPagesReady && !sectionsOf(adminPages, params.slug).some((s) => s.slug === sectionParam);
    useEffect(() => {
      if (!staleSectionIntent || typeof window === "undefined") return;
      router.navigate(`${pathname}${searchWithoutIntent(window.location.search)}${window.location.hash}`, { replace: true });
    }, [staleSectionIntent, pathname]); // eslint-disable-line react-hooks/exhaustive-deps
    const { t } = useI18n();
    const type = (contentTypes ?? []).find((c) => c.slug === params.slug);
    const back = <Button variant="ghost" size="sm" onPress={() => navigate("home")}>{t("pages.back")}</Button>;

    // This route IS the block/page builder, so a deployment that hides it hides this too;
    // otherwise the flag is bypassed by typing the URL, or by a stale link.
    if (pagesHidden()) return <Notice action={back}>{t("pages.builderDisabled")}</Notice>;

    // `null` = listContentTypes has not answered yet; `failed` = it answered with an error and
    // this screen cannot name its own type. The two used to collapse into an empty array, so a
    // 5xx (or a session outside `editorRoles ∪ reviewerRoles`, which cannot call
    // listContentTypes at all) sat on "Loading…" forever with the way back suppressed.
    if (contentTypesFailed) {
      return <Notice action={<Button variant="ghost" size="sm" onPress={refreshContentTypes}>{t("pages.typesRetry")}</Button>}>{t("pages.typesLoadFailed")}</Notice>;
    }
    if (contentTypes === null) return <Notice>{t("common.loading")}</Notice>;
    // Nothing is fetched for a slug that is not a content type: the list would be empty and
    // the heading unlabelled, and both round trips are wasted.
    if (!type) return <Notice action={back}>{t("pages.unknownType", { slug: params.slug })}</Notice>;

    // The custom screens shown as sections of this type (X5, see `type-sections.ts`), and the
    // one `?section=` opens. A slug that names none of them (stale, or not this caller's) falls
    // back to the list rather than to an error: the list is what the address is about.
    // A cold load of `?section=` waits for the listing rather than rendering the list in the
    // meantime: that would fetch pages nobody asked for and let the list consume an intent
    // (`?intent=create`) meant for the section's screen.
    if (sectionParam !== null && !adminPagesReady) return <Notice>{t("common.loading")}</Notice>;
    const sections = sectionsOf(adminPages, type.slug);
    const open = sections.find((s) => s.slug === sectionParam);
    if (open) {
      return (
        <>
          <ListHeader lead={type.name} em={open.label} />
          <div className={WRAP}>
            <TypeTabs active={sectionTabKey(open.slug)} sections={sections} overview={TypeOverview !== null} />
          </div>
          {/* Keyed on the slug, as on `/apps/:slug`: the blocks, the form values, a panel's
              state and a delivered `?intent=` belong to one screen. */}
          <AdminScreen key={open.slug} def={open} titled={false} />
        </>
      );
    }
    // Until the stale section's intent is gone from the URL (see `staleSectionIntent`).
    if (staleSectionIntent) return <Notice>{t("common.loading")}</Notice>;

    // The overview (`slots.typeOverview`, X5) is the default view when the deployment has one:
    // the bare address, with no status and no section. "All" is then `?status=all`.
    if (TypeOverview !== null && search.status === undefined) {
      // An intent (`?intent=create`) belongs to the list, which does not mount here: move it
      // to `?status=all`, where the list delivers it and the overview cannot take back over.
      if (intentAway !== null) return <Notice>{t("common.loading")}</Notice>;
      const listPath = router.stripBasePath(router.buildPagePath("type", { slug: type.slug }));
      return (
        <>
          <ListHeader lead={type.name} em={t("pages.tab.overview")} />
          <div className={WRAP}>
            <TypeTabs active="overview" sections={sections} overview />
            <TypeOverview
              key={type.slug}
              contentType={type}
              statuses={cms.pagesByStatus ? STATUS_FILTERS : []}
              onStatus={(status) => router.navigate(`${listPath}?status=${status ?? "all"}`)}
              // The list opens New page on `intent=create` only for an author, so only an author
              // is offered the link (the create menu applies the same rule).
              {...(cmsReady && cms.canEdit ? { createHref: withIntent(router.buildPagePath("type", { slug: type.slug } as never), "create") } : {})}
              href={(page, params, opts) => (opts?.intent ? withIntent(router.buildPagePath(page as never, params as never), opts.intent) : router.buildPagePath(page as never, params as never))}
              navigate={(page, params) => navigate(page as never, (params ? { params } : undefined) as never)}
            />
          </div>
        </>
      );
    }

    return (
      <PageList
        api={api}
        // Keyed on the slug so switching tabs REMOUNTS the list: buzola renders the same
        // component instance across a params-only change, and PageList holds the rows,
        // the paging offset and any open create-modal, all of which belong to one type.
        key={type.slug}
        type={type}
        sections={sections}
        overview={TypeOverview !== null}
        onOpen={(p) => navigate("page", { params: { pageId: p.id } })}
        onError={setError}
      />
    );
  });
