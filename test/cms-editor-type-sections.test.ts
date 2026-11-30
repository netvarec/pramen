// Sections under a content type's page list (docs/decisions/0001, X5): which custom screens are
// shown as a section, in what order, and that such a screen leaves the main nav only while its
// parent list is rendered.

import { describe, expect, test } from "bun:test";
import { buildNav, type NavInput } from "../packages/cms-editor/src/nav";
import { searchWithSection, sectionFromTabKey, sectionsOf, sectionTabKey, shownAsSection } from "../packages/cms-editor/src/type-sections";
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
