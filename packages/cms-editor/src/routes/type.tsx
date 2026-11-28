// One content type's page list (`/types/:slug`). The pooled list at `/` is what a
// single-type deployment wants; the moment a deployment declares two (pages AND articles,
// say) that list stops being a list of anything in particular: same column, same rows,
// nothing to tell a landing page from a news item. This route is that list scoped to one
// type, and `_layout` gives each type a tab pointing at it.

import { createPage, useNavigate, useSearchParams } from "@buzola/router";
import { Button } from "@podoba/react";
import { useApp } from "../app-context";
import { AdminPageView } from "../blockkit";
import { WRAP } from "../chrome";
import { ListHeader, Notice, PageList, pagesHidden, TypeTabs } from "../components";
import { useI18n } from "../i18n";
import { SECTION_PARAM, sectionsOf, sectionTabKey } from "../type-sections";
import { adminPageKind } from "../types";
import { PanelRoute } from "./admin-page";

export default createPage()
  .params({ slug: "string" })
  .route("/types/:slug")
  .render(function ContentTypeRoute({ params }) {
    const { contentTypes, contentTypesFailed, refreshContentTypes, api, setError, adminPages, adminPagesReady } = useApp();
    const navigate = useNavigate();
    const search = useSearchParams<Record<string, string | string[]>>();
    const sectionParam = typeof search[SECTION_PARAM] === "string" ? search[SECTION_PARAM] : null;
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
            <TypeTabs active={sectionTabKey(open.slug)} sections={sections} />
          </div>
          {/* Keyed on the slug, as on `/apps/:slug`: the blocks, the form values and a panel's
              state belong to one screen. */}
          {adminPageKind(open) === "panel" ? (
            <PanelRoute key={open.slug} slug={open.slug} />
          ) : (
            <AdminPageView api={api} key={open.slug} slug={open.slug} label={open.label} titled={false} onError={setError} />
          )}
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
        onOpen={(p) => navigate("page", { params: { pageId: p.id } })}
        onError={setError}
      />
    );
  });
