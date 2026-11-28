// `duplicatePage`: a whole-page copy in ONE handler. Built from the editor's existing RPCs
// it took five or more calls with no transaction around them, and the copy detached every
// shared block. The rules under test: the copy is always a draft; fields, SEO (minus the
// canonical) and terms come along; placements keep region and position; a shared block
// stays SHARED (same block id), any other block becomes an independent copy; the content
// type's default blocks are not scaffolded; nothing is left behind when it fails.
//
// Real handlers, real ACL, real Db over bun:sqlite (harness as in cms-archive-page.test.ts).
// The harness runs handlers WITHOUT a surrounding transaction, which is exactly the D1
// store's situation, so the failure test exercises the compensating cleanup.

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { defineSchema } from "../packages/server/src/sdk/schema";
import { policy, role } from "../packages/server/src/sdk/acl";
import { authorizeHandler } from "../packages/server/src/sdk/handlers";
import { compileAcl } from "../packages/server/src/runtime/acl";
import { Db } from "../packages/server/src/runtime/db";
import { migrate } from "../packages/server/src/runtime/migrate";
import { bunSqliteDriver } from "./sqlite-driver";
import { cmsSchema, cmsPolicies, createCmsHandlers } from "../packages/cms/src/index";

type H = { run: (c: unknown, i: unknown) => Promise<any>; auth?: unknown; input?: (raw: unknown) => unknown };
const EDITOR = { userId: "ed", roles: ["editor"] };
const REVIEWER = { userId: "rev", roles: ["reviewer"] };

async function setup() {
  const schema = defineSchema({ ...cmsSchema });
  const driver = bunSqliteDriver(new Database(":memory:"));
  await migrate(driver, schema);
  const pol = cmsPolicies();
  // `narrow`: an editor whose cms_pages read grant leaves out `metaTitle` (a deployment with
  // field-restricted read policies). Everything else as `editor`.
  const narrowPages = [
    ...pol.editor.filter((p) => !(p.entity === "cms_pages" && p.action === "read")),
    policy("narrow:pages:read", "cms_pages", "read", {
      where: { deletedAt: { isNull: true } },
      fields: ["id", "typeId", "title", "slug", "status", "locale", "fields", "metaDescription", "robots", "ogTitle", "ogDescription", "ogImage", "structuredData", "version"],
    }),
  ];
  // `perRow`: `metaTitle` readable, but only on the page with slug `other` (a second,
  // row-restricted policy merged with one that admits every row without it). The column
  // passes the engine's selectability check and is stripped on every other row.
  const pageColsWithout = ["id", "typeId", "title", "slug", "status", "locale", "fields", "metaDescription", "robots", "ogTitle", "ogDescription", "ogImage", "structuredData", "version"];
  const perRowPages = [
    ...pol.editor.filter((p) => !(p.entity === "cms_pages" && p.action === "read")),
    policy("perrow:pages:read", "cms_pages", "read", { where: { deletedAt: { isNull: true } }, fields: pageColsWithout }),
    policy("perrow:other:read", "cms_pages", "read", { where: { slug: "other", deletedAt: { isNull: true } }, fields: [...pageColsWithout, "metaTitle"] }),
  ];
  const acl = compileAcl([role("anonymous", pol.public), role("editor", pol.editor), role("reviewer", pol.editor), role("narrow", narrowPages), role("perRow", perRowPages)]);
  const mk = (identity: any, wrap: (db: Db) => unknown = (db) => db) => ({
    db: wrap(new Db(driver, { acl, identity, schema } as never, schema)),
    env: {},
    identity,
    tenant: "main",
    tasks: { enqueue: async () => {} },
  });
  const handlers = createCmsHandlers() as unknown as Record<string, H>;
  const call = async (name: string, ctx: any, raw: unknown) => {
    const h = handlers[name]!;
    if (h.auth !== undefined && !authorizeHandler(h.auth as never, ctx.identity)) throw new Error("forbidden");
    return h.run(ctx, h.input ? h.input(raw) : raw);
  };
  const ed = mk(EDITOR);
  const rev = mk(REVIEWER);
  // SYSTEM-scoped, so trashed rows and every table count, whatever the editor policy reads.
  const sys = new Db(driver, { acl, identity: null, schema, system: true } as never, schema);
  const count = async (table: string) => ((await sys.find({ from: table as never, limit: 10_000 })) as unknown[]).length;

  await call("createBlockType", ed, { name: "Text", slug: "text", fieldsSchema: [{ name: "body", type: "text" }] });
  const ct = await call("createContentType", ed, {
    name: "Page",
    slug: "page",
    regions: [{ name: "main" }, { name: "aside" }],
    fieldsSchema: [{ name: "subtitle", type: "text" }],
    // Scaffolded by createPage; a duplicate must NOT add these on top of the copied blocks.
    defaultBlocks: [{ blockTypeSlug: "text", region: "main", fields: { body: "default" } }],
  });
  const src = await call("createPage", ed, { typeId: ct.id, title: "Original", slug: "original", fields: { subtitle: "Sub" } });
  // Drop the scaffolded default so the source holds exactly what the test places.
  const pre = await call("getPage", ed, { slug: "original", preview: true });
  for (const b of Object.values(pre.regions as Record<string, { id: string }[]>).flat()) await call("removeBlock", ed, { pageBlockId: b.id });

  const own1 = await call("addBlock", ed, { pageId: src.id, blockTypeSlug: "text", region: "main", fields: { body: "first" } });
  const own2 = await call("addBlock", ed, { pageId: src.id, blockTypeSlug: "text", region: "main", fields: { body: "second" } });
  const shared = await call("addBlock", ed, { pageId: src.id, blockTypeSlug: "text", region: "aside", fields: { body: "shared" }, isReusable: true });
  // The same reusable block placed a second time, with a per-placement override.
  await call("placeBlock", ed, { pageId: src.id, blockId: shared.block.id, region: "main", overrides: { body: "overridden" } });

  await call("updatePageSeo", ed, { pageId: src.id, metaTitle: "Meta", metaDescription: "Desc", canonicalUrl: "https://example.com/original", robots: "noindex", ogTitle: "OG" });
  await call("createTaxonomy", ed, { slug: "topic", label: "Topic" });
  const term = await call("createTerm", ed, { taxonomy: "topic", slug: "sport", label: "Sport" });
  await call("setPageTerms", ed, { pageId: src.id, termIds: [term.id] });
  await call("publishPage", rev, { pageId: src.id });

  return { mk, call, handlers, ed, rev, count, src, own1, own2, shared, term, ct };
}

const placementsOf = async (call: any, ctx: any, pageId: string) =>
  ((await ctx.db.find({ from: "cms_page_blocks", where: { pageId }, orderBy: { column: "position" } })) as any[])
    .map((p) => ({ region: p.region, position: p.position, blockId: p.blockId, isShared: p.isShared, overrides: p.overrides }))
    .sort((a, b) => a.region.localeCompare(b.region) || a.position - b.position);

describe("duplicatePage", () => {
  test("the copy is a draft under the new title and slug, with the source's fields, SEO and terms", async () => {
    const { call, ed, src, term } = await setup();
    const copy = await call("duplicatePage", ed, { pageId: src.id, title: "Copy", slug: "copy" });
    expect(copy).toMatchObject({ title: "Copy", slug: "copy", status: "draft", typeId: src.typeId, locale: src.locale });
    const row = await call("getPageById", ed, { pageId: copy.id });
    expect(row.fields).toEqual({ subtitle: "Sub" });
    expect(row).toMatchObject({ metaTitle: "Meta", metaDescription: "Desc", robots: "noindex", ogTitle: "OG" });
    // A copied canonical would name the source as the canonical page of the copy.
    expect(row.canonicalUrl ?? null).toBeNull();
    expect(row.currentRevisionId ?? null).toBeNull();
    expect(row.publishedAt ?? null).toBeNull();
    // A new logical page, not a locale of the source.
    expect(row.translationGroupId).not.toBe(src.translationGroupId);
    expect(((await call("listPageTerms", ed, { pageId: copy.id })) as { id: string }[]).map((t) => t.id)).toEqual([term.id]);
  });

  test("never published: the public API does not serve the copy, the source stays live", async () => {
    const { mk, call, ed, src } = await setup();
    await call("duplicatePage", ed, { pageId: src.id, title: "Copy", slug: "copy" });
    await expect(call("getPage", mk(null), { slug: "copy" })).rejects.toThrow(/not found/);
    expect((await call("getPage", mk(null), { slug: "original" })).page.title).toBe("Original");
  });

  test("placements keep region and position; the default blocks are not scaffolded on top", async () => {
    const { call, ed, src } = await setup();
    const copy = await call("duplicatePage", ed, { pageId: src.id, title: "Copy", slug: "copy" });
    const a = await placementsOf(call, ed, src.id);
    const b = await placementsOf(call, ed, copy.id);
    expect(b.map((p) => [p.region, p.position])).toEqual(a.map((p) => [p.region, p.position]));
    const preview = await call("getPage", ed, { slug: "copy", preview: true });
    expect(preview.regions.main.map((x: any) => x.fields.body)).toEqual(["first", "second", "overridden"]);
    expect(preview.regions.aside.map((x: any) => x.fields.body)).toEqual(["shared"]);
  });

  test("a shared block stays shared: the copy places the SAME block, overrides included", async () => {
    const { call, ed, src, shared } = await setup();
    const copy = await call("duplicatePage", ed, { pageId: src.id, title: "Copy", slug: "copy" });
    const sharedOnCopy = (await placementsOf(call, ed, copy.id)).filter((p) => p.blockId === shared.block.id);
    expect(sharedOnCopy).toHaveLength(2);
    expect(sharedOnCopy.every((p) => p.isShared === true)).toBe(true);
    expect(sharedOnCopy.find((p) => p.region === "main")!.overrides).toEqual({ body: "overridden" });
    // Edit it once, it changes on both pages.
    await call("updateBlock", ed, { blockId: shared.block.id, fields: { body: "edited once" } });
    for (const slug of ["original", "copy"]) {
      expect((await call("getPage", ed, { slug, preview: true })).regions.aside[0].fields.body).toBe("edited once");
    }
  });

  // The other branch of "shared": a SHARED placement of a block that was never marked
  // reusable (`placeBlock` of an ordinary block). The placement decides, so it stays shared.
  test("a shared placement of a non-reusable block also stays shared", async () => {
    const { call, ed, src, own1 } = await setup();
    await call("placeBlock", ed, { pageId: src.id, blockId: own1.block.id, region: "aside" });
    const copy = await call("duplicatePage", ed, { pageId: src.id, title: "Copy", slug: "copy" });
    const aside = (await placementsOf(call, ed, copy.id)).filter((p) => p.region === "aside");
    const own1OnCopy = aside.filter((p) => p.blockId === own1.block.id);
    expect(own1OnCopy).toHaveLength(1);
    expect(own1OnCopy[0]!.isShared).toBe(true);
    // …while its ordinary placement in `main` became an independent copy.
    expect((await placementsOf(call, ed, copy.id)).filter((p) => p.region === "main" && p.blockId === own1.block.id)).toHaveLength(0);
  });

  test("a source in another locale is copied into that locale, and the slug is checked there", async () => {
    const { call, ed, ct } = await setup();
    const cs = await call("createPage", ed, { typeId: ct.id, title: "Česky", slug: "cesky", locale: "cs" });
    await call("createPage", ed, { typeId: ct.id, title: "Taken", slug: "taken", locale: "cs" });
    // `copy` is free in `cs` even though `en` could hold it; `taken` is not.
    await call("createPage", ed, { typeId: ct.id, title: "English copy", slug: "copy", locale: "en" });
    const copy = await call("duplicatePage", ed, { pageId: cs.id, title: "Kopie", slug: "copy" });
    expect(copy.locale).toBe("cs");
    await expect(call("duplicatePage", ed, { pageId: cs.id, title: "Kopie", slug: "taken" })).rejects.toThrow(/already exists|slug/);
  });

  // Under a field-restricted read grant a column the caller cannot read must not be copied
  // as an empty value: the explicit `select` turns it into a 403 before anything is written.
  test("a source column the caller may not read is a 403, not a null copied into the new page", async () => {
    const { mk, handlers, src, count } = await setup();
    const before = await count("cms_pages");
    const narrow = mk({ userId: "n", roles: ["narrow"] });
    await expect(handlers.duplicatePage!.run(narrow, { pageId: src.id, title: "Copy", slug: "copy" })).rejects.toThrow(expect.objectContaining({ status: 403 }));
    expect(await count("cms_pages")).toBe(before);
  });

  // …and a column readable only on OTHER rows (a per-row grant) is a 403 too: it passes the
  // engine's `select` check, is stripped on this row, and must not be copied as null.
  test("a column readable only through a per-row grant on other pages is a 403 as well", async () => {
    const { mk, call, ed, handlers, src, ct, count } = await setup();
    await call("createPage", ed, { typeId: ct.id, title: "Other", slug: "other" });
    const before = await count("cms_pages");
    const perRow = mk({ userId: "p", roles: ["perRow"] });
    // The engine admits the `select` (metaTitle IS readable, on `other`), so the refusal must
    // come from the per-row presence check, named in its message.
    await expect(handlers.duplicatePage!.run(perRow, { pageId: src.id, title: "Copy", slug: "copy" })).rejects.toThrow(expect.objectContaining({ status: 403, message: expect.stringMatching(/cms_pages column .* cannot be copied whole/) }));
    expect(await count("cms_pages")).toBe(before);
  });

  test("any other block is an independent copy: editing it never touches the source", async () => {
    const { call, ed, src, own1, own2 } = await setup();
    const copy = await call("duplicatePage", ed, { pageId: src.id, title: "Copy", slug: "copy" });
    const ids = (await placementsOf(call, ed, copy.id)).filter((p) => p.region === "main" && !p.isShared).map((p) => p.blockId);
    expect(ids).toHaveLength(2);
    expect(ids).not.toContain(own1.block.id);
    expect(ids).not.toContain(own2.block.id);
    await call("updateBlock", ed, { blockId: ids[0], fields: { body: "changed on the copy" } });
    expect((await call("getPage", ed, { slug: "original", preview: true })).regions.main[0].fields.body).toBe("first");
    expect((await call("getPage", ed, { slug: "copy", preview: true })).regions.main[0].fields.body).toBe("changed on the copy");
  });

  test("an audit row on the copy names the source", async () => {
    const { call, ed, src } = await setup();
    const copy = await call("duplicatePage", ed, { pageId: src.id, title: "Copy", slug: "copy" });
    const audit = (await ed.db.find({ from: "cms_audit", where: { pageId: copy.id } })) as any[];
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "duplicate", toStatus: "draft", actor: "ed" });
    expect(audit[0].note).toContain(src.id);
  });

  test("a taken slug is refused before anything is written", async () => {
    const { call, ed, src, count } = await setup();
    const before = { pages: await count("cms_pages"), blocks: await count("cms_blocks"), placements: await count("cms_page_blocks") };
    await expect(call("duplicatePage", ed, { pageId: src.id, title: "Copy", slug: "original" })).rejects.toThrow(/already exists|slug/);
    expect({ pages: await count("cms_pages"), blocks: await count("cms_blocks"), placements: await count("cms_page_blocks") }).toEqual(before);
  });

  test("a trashed or unknown source is a 404", async () => {
    const { call, ed, src } = await setup();
    await expect(call("duplicatePage", ed, { pageId: "missing", title: "Copy", slug: "copy" })).rejects.toThrow(/not found/);
    await call("deletePage", ed, { pageId: src.id });
    await expect(call("duplicatePage", ed, { pageId: src.id, title: "Copy", slug: "copy" })).rejects.toThrow(/not found/);
  });

  test("editor-gated: an anonymous caller and a reviewer-only session may not duplicate", async () => {
    const { mk, call, rev, src } = await setup();
    await expect(call("duplicatePage", mk(null), { pageId: src.id, title: "Copy", slug: "copy" })).rejects.toThrow(/forbidden/);
    await expect(call("duplicatePage", rev, { pageId: src.id, title: "Copy", slug: "copy" })).rejects.toThrow(/forbidden/);
  });

  test("title, slug and pageId are required and non-empty", () => {
    const parse = (createCmsHandlers() as unknown as Record<string, H>).duplicatePage!.input!;
    for (const bad of [{}, { pageId: "p", title: "T" }, { pageId: "p", title: " ", slug: "s" }, { pageId: "p", title: "T", slug: 1 }]) {
      expect(() => parse(bad)).toThrow(expect.objectContaining({ status: 400 }));
    }
  });

  // Without a surrounding transaction (the D1 store), a write failing halfway used to leave
  // a half-built draft. The handler removes what it created, then rethrows.
  test("a write failing halfway leaves nothing behind", async () => {
    const { mk, call, src, count } = await setup();
    const before = { pages: await count("cms_pages"), blocks: await count("cms_blocks"), placements: await count("cms_page_blocks"), terms: await count("cms_page_terms") };
    const failing = mk(EDITOR, (db) => new Proxy(db, {
      get(target, prop, recv) {
        if (prop === "insert") {
          return (table: string, row: unknown) => {
            if (table === "cms_page_terms") throw new Error("injected failure");
            return target.insert(table as never, row as never);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }));
    await expect(call("duplicatePage", failing, { pageId: src.id, title: "Copy", slug: "copy" })).rejects.toThrow(/injected failure/);
    expect({ pages: await count("cms_pages"), blocks: await count("cms_blocks"), placements: await count("cms_page_blocks"), terms: await count("cms_page_terms") }).toEqual(before);
  });

  // …and when the cleanup itself fails (typically the same transient store error), the
  // ORIGINAL error still propagates and what was left behind is logged by table and id.
  test("a failed cleanup keeps the original error and logs what it could not remove", async () => {
    const { mk, call, src } = await setup();
    const failing = mk(EDITOR, (db) => new Proxy(db, {
      get(target, prop, recv) {
        if (prop === "insert") {
          return (table: string, row: unknown) => {
            if (table === "cms_page_terms") throw new Error("injected failure");
            return target.insert(table as never, row as never);
          };
        }
        if (prop === "exec") {
          return (sql: string, ...params: unknown[]) => {
            if (sql.startsWith("DELETE")) throw new Error("cleanup down");
            return target.exec(sql, ...(params as never[]));
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }));
    const logged: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    try {
      await expect(call("duplicatePage", failing, { pageId: src.id, title: "Copy", slug: "copy" })).rejects.toThrow(/injected failure/);
    } finally {
      console.error = orig;
    }
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`duplicatePage of page ${src.id}`);
    expect(logged[0]).toMatch(/cms_pages:[0-9a-f-]{36}/);
    expect(logged[0]).toMatch(/cms_page_blocks:[0-9a-f-]{36}/);
  });
});
