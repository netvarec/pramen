// Sections under a content type's page list (docs/decisions/0001, X5): which custom screens are
// shown as a section, in what order, and that such a screen leaves the main nav only while its
// parent list is rendered.

import { describe, expect, test } from "bun:test";
import { buildNav, type NavInput } from "../packages/cms-editor/src/nav";
import { overviewIntentTarget, searchWithSection, sectionFromTabKey, sectionsOf, sectionTabKey, shownAsSection, typeTabTarget } from "../packages/cms-editor/src/type-sections";
import { DEFAULT_CAPABILITIES, type AdminPageMeta, type ContentType } from "../packages/cms-editor/src/types";

const TYPES: ContentType[] = [
  { id: "t-page", name: "Pages", slug: "page" },
  { id: "t-article", name: "Articles", slug: "article" },
];
const navigation: AdminPageMeta = { slug: "navigation", label: "Navigation", kind: "panel", navOrder: 20, section: { contentType: "page" } };
const redirects: AdminPageMeta = { slug: "seo", label: "SEO", navOrder: 10, section: { contentType: "page" } };
const orphan: AdminPageMeta = { slug: "orphan", label: "Orphan", section: { contentType: "gone" } };
const plain: AdminPageMeta = { slug: "dispatch", label: "Dispatch" };
const ctx = { contentTypes: TYPES, splitByType: true, hidePages: false };

describe("shownAsSection", () => {
  test("only while its parent list is rendered", () => {
    expect(shownAsSection(navigation, ctx)).toBe(true);
    expect(shownAsSection(plain, ctx)).toBe(false);
    // A type that does not exist (renamed, deleted, a typo): stays in the nav.
    expect(shownAsSection(orphan, ctx)).toBe(false);
    // No per-type lists: pooled pages, a collections-only deployment, types not loaded yet.
    expect(shownAsSection(navigation, { ...ctx, splitByType: false })).toBe(false);
    expect(shownAsSection(navigation, { ...ctx, hidePages: true })).toBe(false);
    expect(shownAsSection(navigation, { ...ctx, contentTypes: null })).toBe(false);
  });
});

describe("sectionsOf", () => {
  test("a type's sections, by navOrder", () => {
    expect(sectionsOf([navigation, plain, redirects, orphan], "page").map((p) => p.slug)).toEqual(["seo", "navigation"]);
    expect(sectionsOf([navigation, plain], "article")).toEqual([]);
  });
});

describe("tab keys and the address", () => {
  test("a section key cannot collide with a status tab", () => {
    expect(sectionTabKey("published")).toBe("section:published");
    expect(sectionFromTabKey("section:published")).toBe("published");
    expect(sectionFromTabKey("published")).toBeNull();
  });

  test("opening a section drops the status filter and keeps the rest", () => {
    expect(searchWithSection("?status=drafts&intent=create", "seo")).toBe("?intent=create&section=seo");
    expect(searchWithSection("", "seo")).toBe("?section=seo");
  });
});

describe("the main nav", () => {
  const keys = (over: Partial<NavInput>) =>
    buildNav({
      collections: [],
      adminPages: [navigation, plain, orphan],
      contentTypes: TYPES,
      cms: { ...DEFAULT_CAPABILITIES, canEdit: false },
      hidePages: false,
      splitByType: true,
      isAdmin: false,
      extraNav: [],
      ...over,
    }).map((e) => e.key);

  test("a screen shown as a section leaves the nav", () => {
    const k = keys({});
    expect(k).not.toContain("app:navigation");
    expect(k).toContain("app:dispatch");
    expect(k).toContain("app:orphan");
  });

  test("and stays in it whenever the parent list is not rendered", () => {
    expect(keys({ splitByType: false })).toContain("app:navigation");
    expect(keys({ hidePages: true })).toContain("app:navigation");
  });
});

describe("where a tab of a type's list goes (typeTabTarget)", () => {
  const none = { overview: false, search: "" };
  const withOverview = { overview: true, search: "" };

  test("without an overview, All is the bare address and a status change replaces", () => {
    expect(typeTabTarget("all", "drafts", none)).toEqual({ search: "", replace: true });
    expect(typeTabTarget("published", "all", none)).toEqual({ search: "?status=published", replace: true });
  });

  test("with an overview, the bare address is the overview and All names itself", () => {
    expect(typeTabTarget("overview", "drafts", withOverview)).toEqual({ search: "", replace: false });
    expect(typeTabTarget("all", "overview", withOverview)).toEqual({ search: "?status=all", replace: false });
    expect(typeTabTarget("drafts", "all", withOverview)).toEqual({ search: "?status=drafts", replace: true });
  });

  test("moving between screens pushes, between sections replaces", () => {
    expect(typeTabTarget(sectionTabKey("seo"), "all", { overview: false, search: "?status=drafts" })).toEqual({ search: "?section=seo", replace: false });
    expect(typeTabTarget(sectionTabKey("nav"), sectionTabKey("seo"), none)).toEqual({ search: "?section=nav", replace: true });
    expect(typeTabTarget("published", sectionTabKey("seo"), none)).toEqual({ search: "?status=published", replace: false });
  });
});

describe("an intent on the overview (overviewIntentTarget)", () => {
  test("moves to the whole list, keeping the rest of the query", () => {
    expect(overviewIntentTarget("?intent=create")).toBe("?intent=create&status=all");
    expect(overviewIntentTarget("?a=1&intent=create")).toBe("?a=1&intent=create&status=all");
  });

  test("stays where there is a status, a section, or no intent", () => {
    expect(overviewIntentTarget("?intent=create&status=drafts")).toBeNull();
    expect(overviewIntentTarget("?intent=create&section=seo")).toBeNull();
    expect(overviewIntentTarget("")).toBeNull();
  });
});
