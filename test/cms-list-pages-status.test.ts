// `listPages({ status })`: the list narrowed by workflow status ON THE SERVER.
//
// A status tab ("Published", "Drafts", "Archived") filtering the list client-side is
// filtering a capped list, so it loses every match past the cap; avoiding that meant
// scanning the whole list page by page, one round trip per page. Same argument as
// `contentType` (cms-page-types.test.ts), so the same invariants: an unknown value matches
// nothing, never everything, and the cap/order/paging hold on the filtered branch too.
//
// Real handlers, real ACL, real Db over bun:sqlite (harness as in cms-archive-page.test.ts).

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { defineSchema } from "../packages/server/src/sdk/schema";
import { allow, policy, role } from "../packages/server/src/sdk/acl";
import { authorizeHandler } from "../packages/server/src/sdk/handlers";
import { compileAcl } from "../packages/server/src/runtime/acl";
import { Db } from "../packages/server/src/runtime/db";
import { migrate } from "../packages/server/src/runtime/migrate";
import { bunSqliteDriver } from "./sqlite-driver";
import { cmsSchema, cmsPolicies, createCmsHandlers, PAGE_STATUSES, PAGE_STATUS_FILTER_MAX } from "../packages/cms/src/index";

type H = { run: (c: unknown, i: unknown) => Promise<any>; auth?: unknown; input?: (raw: unknown) => unknown };
const EDITOR = { userId: "ed", roles: ["editor"] };
const REVIEWER = { userId: "rev", roles: ["reviewer"] };

async function setup() {
  const schema = defineSchema({ ...cmsSchema });
  const driver = bunSqliteDriver(new Database(":memory:"));
  await migrate(driver, schema);
  const pol = cmsPolicies();
  const acl = compileAcl([role("anonymous", pol.public), role("editor", pol.editor), role("reviewer", pol.editor)]);
  const mk = (identity: any) => ({
    db: new Db(driver, { acl, identity, schema } as never, schema),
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
  const page = await call("createContentType", ed, { name: "Page", slug: "page", regions: [{ name: "main" }] });
  const article = await call("createContentType", ed, { name: "Article", slug: "article", regions: [{ name: "main" }] });
  const mkPage = (typeId: string, slug: string) => call("createPage", ed, { typeId, title: slug, slug });

  const draft = await mkPage(page.id, "draft");
  const review = await mkPage(page.id, "review");
  await call("submitForReview", ed, { pageId: review.id });
  const rejected = await mkPage(page.id, "rejected");
  await call("submitForReview", ed, { pageId: rejected.id });
  await call("reject", rev, { pageId: rejected.id });
  const published = await mkPage(page.id, "published");
  await call("publishPage", rev, { pageId: published.id });
  const archived = await mkPage(page.id, "archived");
  await call("archivePage", ed, { pageId: archived.id });
  const trashed = await mkPage(page.id, "trashed");
  await call("publishPage", rev, { pageId: trashed.id });
  await call("deletePage", ed, { pageId: trashed.id });
  const news = await mkPage(article.id, "news");
  await call("publishPage", rev, { pageId: news.id });
  // `createdAt` has millisecond resolution and the fixture is built faster than that, so pin
  // the creation order (oldest first, as created) to make "newest first" deterministic.
  const created = [draft, review, rejected, published, archived, trashed, news];
  for (const [i, p] of created.entries()) {
    await driver.exec("UPDATE cms_pages SET createdAt = ? WHERE id = ?", [new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), p.id]);
  }

  const list = async (input: Record<string, unknown>) => ((await call("listPages", ed, input)) as { slug: string }[]).map((p) => p.slug).sort();
  return { list, call, ed, driver, schema, ids: { draft, review, rejected, published, archived, trashed, news } };
}

describe("listPages({ status })", () => {
  test("one status narrows the list to it", async () => {
    const { list } = await setup();
    expect(await list({ status: "published" })).toEqual(["news", "published"]);
    expect(await list({ status: "draft" })).toEqual(["draft"]);
    expect(await list({ status: "archived" })).toEqual(["archived"]);
    expect(await list({ status: "review" })).toEqual(["review"]);
    expect(await list({ status: "rejected" })).toEqual(["rejected"]);
  });

  test("a list of statuses matches any of them", async () => {
    const { list } = await setup();
    expect(await list({ status: ["draft", "review", "rejected"] })).toEqual(["draft", "rejected", "review"]);
  });

  // Every status a page can reach is in the exported list, so tabs built from it cover all
  // of them: together they list exactly what the unfiltered list does.
  test("PAGE_STATUSES covers every status a page in the fixture reached", async () => {
    const { list } = await setup();
    expect(await list({ status: [...PAGE_STATUSES] })).toEqual(await list({}));
  });

  test("combines with contentType", async () => {
    const { list } = await setup();
    expect(await list({ contentType: "page", status: "published" })).toEqual(["published"]);
    expect(await list({ contentType: "article", status: "published" })).toEqual(["news"]);
    expect(await list({ contentType: "article", status: "draft" })).toEqual([]);
  });

  // A trashed page keeps its status (`deletePage` only stamps `deletedAt`), so a filter on
  // `published` must not bring it back from the trash.
  test("a trashed page stays out, whatever its status", async () => {
    const { list } = await setup();
    expect(await list({ status: "published" })).not.toContain("trashed");
    expect(await list({})).not.toContain("trashed");
  });

  test("absent or null is unfiltered, the behaviour every existing caller has", async () => {
    const { list } = await setup();
    const all = ["archived", "draft", "news", "published", "rejected", "review"];
    expect(await list({})).toEqual(all);
    expect(await list({ status: null })).toEqual(all);
  });

  // The rule `contentType` already has: a typo or an emptied filter must never read as
  // "here is every page".
  test("an unknown status, an empty string or an empty list matches nothing, never everything", async () => {
    const { list } = await setup();
    expect(await list({ status: "nope" })).toEqual([]);
    expect(await list({ status: "" })).toEqual([]);
    expect(await list({ status: [] })).toEqual([]);
  });

  test("the filtered branch keeps newest-first order and pages with limit/offset", async () => {
    const { call, ed } = await setup();
    const first = (await call("listPages", ed, { status: "published", limit: 1 })) as { slug: string }[];
    const second = (await call("listPages", ed, { status: "published", limit: 1, offset: 1 })) as { slug: string }[];
    expect(first.map((p) => p.slug)).toEqual(["news"]);
    expect(second.map((p) => p.slug)).toEqual(["published"]);
  });

  test("a malformed status is a 400", async () => {
    const parse = (createCmsHandlers() as unknown as Record<string, H>).listPages!.input!;
    for (const bad of [{ status: 1 }, { status: ["draft", 2] }, { status: { in: ["draft"] } }]) {
      expect(() => parse(bad)).toThrow(expect.objectContaining({ status: 400 }));
    }
    expect(parse({ status: "draft" })).toEqual({ status: "draft" });
    expect(parse({ status: ["draft", "review"] })).toEqual({ status: ["draft", "review"] });
    expect(parse({ status: null })).toEqual({});
  });

  // Each entry is bound as its own SQL parameter, and D1 allows about 100 per statement, so
  // an unbounded list was a 500 on D1. De-duplicated first, then capped as a 400.
  test("a status list is de-duplicated and capped", () => {
    const parse = (createCmsHandlers() as unknown as Record<string, H>).listPages!.input!;
    expect(parse({ status: ["draft", "draft", "review"] })).toEqual({ status: ["draft", "review"] });
    expect(parse({ status: Array(200).fill("draft") })).toEqual({ status: ["draft"] });
    const many = Array.from({ length: PAGE_STATUS_FILTER_MAX + 1 }, (_, i) => `s${i}`);
    expect(() => parse({ status: many })).toThrow(expect.objectContaining({ status: 400 }));
    expect(parse({ status: many.slice(0, PAGE_STATUS_FILTER_MAX) })).toEqual({ status: many.slice(0, PAGE_STATUS_FILTER_MAX) });
  });
});

describe("countPages", () => {
  // The number must be the length of the list it labels, for every filter, trash excluded.
  test("counts exactly what listPages lists, for the same filter", async () => {
    const { list, call, ed } = await setup();
    for (const input of [{}, { status: "published" }, { status: ["draft", "review"] }, { contentType: "article" }, { contentType: "page", status: "published" }, { contentType: "nope" }, { status: [] }]) {
      expect(await call("countPages", ed, input), JSON.stringify(input)).toBe((await list(input)).length);
    }
    // The trashed page is in no count.
    expect(await call("countPages", ed, {})).toBe(6);
  });

  test("a narrower row scope counts only what that caller can list", async () => {
    // The no-leak property itself: a caller who may read only published pages gets the count
    // of exactly those, never the editor's number.
    const { call, ed, driver, schema } = await setup();
    const narrow = compileAcl([
      role("limited", [
        policy("limited:pages", "cms_pages", "read", { where: { status: "published", deletedAt: { isNull: true } } }),
        policy("limited:types", "cms_content_types", "read", allow()),
      ]),
    ]);
    const identity = { userId: "lim", roles: ["limited"] };
    const lim = { db: new Db(driver, { acl: narrow, identity, schema } as never, schema), env: {}, identity, tenant: "main" };
    const h = createCmsHandlers() as unknown as Record<string, H>;
    const run = (name: string, input: unknown) => h[name]!.run(lim, h[name]!.input!(input));
    for (const input of [{}, { contentType: "page" }, { status: ["draft", "published"] }]) {
      expect(await run("countPages", input), JSON.stringify(input)).toBe((await run("listPages", input)).length);
    }
    expect(await run("countPages", {})).toBe(2);
    expect(await call("countPages", ed, {})).toBe(6);
  });

  test("validates like listPages and is gated like it", async () => {
    const { call } = await setup();
    const h = createCmsHandlers() as unknown as Record<string, H>;
    expect(() => h.countPages!.input!({ status: 3 })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => h.countPages!.input!({ contentType: 1 })).toThrow(expect.objectContaining({ status: 400 }));
    expect(h.countPages!.auth).toEqual(h.listPages!.auth);
    await expect(call("countPages", { identity: null, db: null }, {})).rejects.toThrow(/forbidden/);
  });
});
