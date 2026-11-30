// Security regressions for the @pramen/cms handlers: media registration and purge, the
// published-only public reads, the review gate on scheduling and approval, and a scheduled
// takedown surviving trash + restore. Real handlers, real ACL, real Db over bun:sqlite, and
// the handler gate applied exactly as runtime/dispatch.ts applies it.

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { defineSchema } from "../packages/server/src/sdk/schema";
import { policy, role } from "../packages/server/src/sdk/acl";
import { authorizeHandler } from "../packages/server/src/sdk/handlers";
import { compileAcl } from "../packages/server/src/runtime/acl";
import { Db } from "../packages/server/src/runtime/db";
import { migrate } from "../packages/server/src/runtime/migrate";
import { createFiles, handleFileRequest, MemoryAdapter } from "../packages/server/src/runtime/storage";
import { bunSqliteDriver } from "./sqlite-driver";
import { cmsSchema, cmsPolicies, createCmsHandlers, cmsTasks, cmsBootstrap, cmsMigrations } from "../packages/cms/src/index";
import { query } from "../packages/server/src/sdk/handlers";

type H = { run: (c: unknown, i: unknown) => Promise<any>; auth?: unknown; input?: (raw: unknown) => unknown };
const SECRET = "secfix-dummy-secret-0123456789";
const BASE = "https://dummy.test";
const EDITOR = { userId: "ed", roles: ["editor"] };
const REVIEWER = { userId: "rev", roles: ["reviewer"] };

class FailingDeleteAdapter extends MemoryAdapter {
  failDeletes = false;
  override async delete(key: string): Promise<void> {
    if (this.failDeletes) throw new Error("dummy storage outage");
    return super.delete(key);
  }
}

async function setup() {
  const schema = defineSchema({ ...cmsSchema });
  const driver = bunSqliteDriver(new Database(":memory:"));
  await migrate(driver, schema);
  const pol = cmsPolicies();
  // `editor` reads drafts (cmsPolicies().editor), which is what a site's deployer token with
  // an editor role reads as.
  // Two narrowed authors for createMedia's duplicate path: one with no read grant on cms_media
  // at all, one whose read scope admits no existing row.
  const withoutMediaRead = pol.editor.filter((p) => !(p.entity === "cms_media" && p.action === "read"));
  const acl = compileAcl([
    role("anonymous", pol.public),
    role("editor", pol.editor),
    role("reviewer", pol.editor),
    role("noMediaRead", withoutMediaRead),
    role("otherMediaOnly", [...withoutMediaRead, policy("other:media:read", "cms_media", "read", { where: { id: "no-such-row" } })]),
  ]);
  const adapter = new FailingDeleteAdapter();
  const files = createFiles({ tenant: "main", secret: SECRET, adapter });
  const enqueued: { kind: string; payload: any; delayMs?: number }[] = [];
  const mk = (identity: any, system = false) => ({
    db: new Db(driver, { acl, identity, schema, system } as never, schema),
    env: {},
    identity,
    tenant: "main",
    files,
    tasks: { enqueue: async (t: any) => void enqueued.push(t) },
  });
  const handlers = createCmsHandlers({ editorRoles: ["editor", "admin", "noMediaRead", "otherMediaOnly"] }) as unknown as Record<string, H>;
  const call = async (name: string, ctx: any, raw: unknown) => {
    const h = handlers[name]!;
    if (h.auth !== undefined && !authorizeHandler(h.auth as never, ctx.identity)) throw new Error("forbidden");
    return h.run(ctx, h.input ? h.input(raw) : raw);
  };
  return { mk, call, enqueued, adapter, files, driver };
}

async function basePage(call: any, ed: any, slug: string, body: string) {
  await call("createBlockType", ed, { name: "Text", slug: "text", fieldsSchema: [{ name: "body", type: "text" }] }).catch(() => {});
  const types = await ed.db.find({ from: "cms_content_types", where: { slug: "page" }, limit: 1 });
  const ct = types[0] ?? (await call("createContentType", ed, { name: "Page", slug: "page", regions: [{ name: "main" }] }));
  const page = await call("createPage", ed, { typeId: ct.id, title: "T", slug });
  const { block } = await call("addBlock", ed, { pageId: page.id, blockTypeSlug: "text", region: "main", fields: { body } });
  return { page, block };
}

const upload = async (files: any, adapter: any, opts: { prefix?: string }) => {
  const signed = await files.signUpload({ contentType: "image/png", filename: "x.png", maxSize: 100, ...opts });
  const bytes = "DUMMY-BYTES";
  const put = await handleFileRequest(
    new Request(BASE + signed.url, { method: "PUT", body: bytes, headers: { "content-length": String(bytes.length) } }),
    { adapter, secret: SECRET },
  );
  expect(put!.status).toBe(200);
  return signed.ref;
};

describe("createMedia registers only a media upload, once", () => {
  test("an app-private key in the same tenant is refused", async () => {
    const { mk, call, files, adapter } = await setup();
    const ref = await upload(files, adapter, {}); // `<tenant>/<rand>`: what an app's signUpload mints
    await expect(call("createMedia", mk(EDITOR), { ref })).rejects.toThrow(/not a media upload/);
  });

  // Once: two rows sharing a blob would let purging one delete the other's bytes. A RETRY of
  // the same registration (its response lost) gets the row it created, so an upload queue can
  // retry safely (docs/decisions/0001, X3).
  test("a media upload registers once; registering it again returns that row, no second one", async () => {
    const { mk, call, files, adapter } = await setup();
    const ref = await upload(files, adapter, { prefix: "media" });
    const row = await call("createMedia", mk(EDITOR), { ref });
    expect(row.id).toBeTruthy();
    const again = await call("createMedia", mk(EDITOR), { ref });
    expect(again.id).toBe(row.id);
    expect(again.existing).toBe(true);
  });

  // Not through the raw duplicate lookup, which sees the trash: a trashed row is not handed
  // back as a success for a file that is not in the library.
  test("a trashed row is not returned: registering its blob again is a 409", async () => {
    const { mk, call, files, adapter } = await setup();
    const ref = await upload(files, adapter, { prefix: "media" });
    const row = await call("createMedia", mk(EDITOR), { ref });
    await call("deleteMedia", mk(EDITOR), { id: row.id });
    await expect(call("createMedia", mk(EDITOR), { ref })).rejects.toThrow(expect.objectContaining({ status: 409 }));
  });

  // The existing row comes back only through the caller's read scope: a caller who cannot read
  // it, or cannot read cms_media at all, gets the same 409 and none of the row's fields.
  test("a row outside the caller's read scope, or no read grant at all, is a 409", async () => {
    const { mk, call, files, adapter } = await setup();
    const ref = await upload(files, adapter, { prefix: "media" });
    await call("createMedia", mk(EDITOR), { ref });
    await expect(call("createMedia", mk({ userId: "o", roles: ["otherMediaOnly"] }), { ref })).rejects.toThrow(expect.objectContaining({ status: 409 }));
    await expect(call("createMedia", mk({ userId: "n", roles: ["noMediaRead"] }), { ref })).rejects.toThrow(expect.objectContaining({ status: 409 }));
  });

  test("the storage key is stored in its own unique column", async () => {
    const { mk, call, files, adapter, driver } = await setup();
    const ref = await upload(files, adapter, { prefix: "media" });
    const row = await call("createMedia", mk(EDITOR), { ref });
    const stored = await driver.exec(`SELECT "fileKey" FROM "cms_media" WHERE "id" = ?`, [row.id]);
    expect(stored[0]?.fileKey).toBe(ref.key);
  });

  test("a registration that passes the duplicate check still cannot insert a second row, and gets the first", async () => {
    // What two overlapping registrations on D1 look like to the second one: the check ran
    // before the first insert landed. Simulated by a row that holds the key in `fileKey` but
    // not in `file`, so the check finds nothing and only the unique index can refuse. The
    // refusal then answers like any repeated registration: the row that won, `existing: true`.
    const { mk, call, files, adapter, driver } = await setup();
    const ref = await upload(files, adapter, { prefix: "media" });
    const winner = "00000000-0000-4000-8000-000000000001";
    await driver.exec(`INSERT INTO "cms_media" ("id", "file", "fileKey") VALUES (?, ?, ?)`, [winner, JSON.stringify({ ...ref, key: "main/media/other" }), ref.key]);
    const res = await call("createMedia", mk(EDITOR), { ref });
    expect(res.id).toBe(winner);
    expect(res.existing).toBe(true);
    const rows = await driver.exec(`SELECT "id" FROM "cms_media"`, []);
    expect(rows).toHaveLength(1);
  });
});

describe("the fileKey backfill", () => {
  const backfill = cmsMigrations.find((m) => m.id === "cms:2026-11-28-media-file-key")!;

  test("keys the oldest row of each key and leaves an existing duplicate NULL", async () => {
    const { mk, driver } = await setup();
    const insert = (id: string, key: string, createdAt: string) =>
      driver.exec(`INSERT INTO "cms_media" ("id", "file", "createdAt") VALUES (?, ?, ?)`, [
        id,
        JSON.stringify({ key, size: 1, contentType: "image/png" }),
        createdAt,
      ]);
    await insert("00000000-0000-4000-8000-00000000000b", "main/media/a", "2026-01-02T00:00:00.000Z");
    await insert("00000000-0000-4000-8000-00000000000a", "main/media/a", "2026-01-01T00:00:00.000Z");
    await insert("00000000-0000-4000-8000-00000000000c", "main/media/c", "2026-01-03T00:00:00.000Z");
    const ctx = { db: mk(EDITOR, true).db, driver, schema: defineSchema({ ...cmsSchema }), partition: "default" };
    await backfill.up(ctx as never);
    await backfill.up(ctx as never); // a second pass changes nothing and does not throw
    const rows = await driver.exec(`SELECT "id", "fileKey" FROM "cms_media" ORDER BY "id"`, []);
    expect(rows.map((r: any) => [r.id.slice(-1), r.fileKey])).toEqual([
      ["a", "main/media/a"],
      ["b", null],
      ["c", "main/media/c"],
    ]);
  });

  test("on a Postgres-shaped store it never tries json_extract, and the ORM walk does the same job", async () => {
    // A failed statement aborts a Postgres transaction for good, so the SQL path must not even
    // be attempted there. The driver below refuses any json_extract outright.
    const { mk, driver } = await setup();
    await driver.exec(`INSERT INTO "cms_media" ("id", "file", "createdAt") VALUES (?, ?, ?)`, ["00000000-0000-4000-8000-00000000000a", JSON.stringify({ key: "main/media/a", size: 1, contentType: "image/png" }), "2026-01-01T00:00:00.000Z"]);
    await driver.exec(`INSERT INTO "cms_media" ("id", "file", "createdAt") VALUES (?, ?, ?)`, ["00000000-0000-4000-8000-00000000000b", JSON.stringify({ key: "main/media/a", size: 1, contentType: "image/png" }), "2026-01-02T00:00:00.000Z"]);
    const pg = {
      ...driver,
      dialect: { ...driver.dialect, placeholder: (n: number) => `$${n}` },
      exec: (sql: string, params: unknown[]) => {
        if (/json_extract/.test(sql)) throw new Error("json_extract attempted on a Postgres-shaped store");
        return driver.exec(sql, params);
      },
    };
    const ctx = { db: mk(EDITOR, true).db, driver: pg, schema: defineSchema({ ...cmsSchema }), partition: "default" };
    await backfill.up(ctx as never);
    const rows = await driver.exec(`SELECT "id", "fileKey" FROM "cms_media" ORDER BY "id"`, []);
    expect(rows.map((r: any) => [r.id.slice(-1), r.fileKey])).toEqual([["a", "main/media/a"], ["b", null]]);
  });
});

describe("purgeMedia never reports a takedown that did not happen", () => {
  test("a failed object delete fails the purge and keeps the row in the trash", async () => {
    const { mk, call, files, adapter } = await setup();
    const ref = await upload(files, adapter, { prefix: "media" });
    const media = await call("createMedia", mk(EDITOR), { ref });
    await call("deleteMedia", mk(EDITOR), { id: media.id });
    adapter.failDeletes = true;
    await expect(call("purgeMedia", mk(REVIEWER), { id: media.id })).rejects.toThrow(/dummy storage outage/);
    const trash = await call("listTrash", mk(REVIEWER), {});
    expect(trash.media.map((m: any) => m.id)).toContain(media.id);
    // The retry, once storage is back, finishes the job.
    adapter.failDeletes = false;
    await call("purgeMedia", mk(REVIEWER), { id: media.id });
    expect(await adapter.head(ref.key)).toBeNull();
  });
});

describe("public reads are published-only whoever calls them", () => {
  test("getPage without preview 404s a draft, even for a caller whose scope reads drafts", async () => {
    const { mk, call } = await setup();
    const ed = mk(EDITOR);
    await basePage(call, ed, "draft-x", "DUMMY-DRAFT");
    await expect(call("getPage", ed, { slug: "draft-x" })).rejects.toThrow(/not found/);
    // Preview stays the way to see a draft.
    const preview = await call("getPage", ed, { slug: "draft-x", preview: true });
    expect(preview.regions.main[0].fields.body).toBe("DUMMY-DRAFT");
  });

  test("an unpublished page's old snapshot is not served", async () => {
    const { mk, call } = await setup();
    const ed = mk(EDITOR);
    const { page } = await basePage(call, ed, "recalled-x", "DUMMY-RECALLED");
    await call("publishPage", mk(REVIEWER), { pageId: page.id });
    expect((await call("getPage", mk(null), { slug: "recalled-x" })).page.status).toBe("published");
    await call("unpublishPage", ed, { pageId: page.id });
    await expect(call("getPage", ed, { slug: "recalled-x" })).rejects.toThrow(/not found/);
  });

  test("listPagesByTerm lists published pages only", async () => {
    const { mk, call, driver } = await setup();
    const ed = mk(EDITOR);
    const { page: draft } = await basePage(call, ed, "draft-t", "x");
    const { page: live } = await basePage(call, ed, "live-t", "y");
    await call("publishPage", mk(REVIEWER), { pageId: live.id });
    const tax = "11111111-1111-4111-8111-111111111111";
    const term = "22222222-2222-4222-8222-222222222222";
    await driver.exec("INSERT INTO cms_taxonomies (id, slug, label) VALUES (?, 'topic', 'Topic')", [tax]);
    await driver.exec("INSERT INTO cms_terms (id, taxonomyId, slug, label) VALUES (?, ?, 'news', 'News')", [term, tax]);
    for (const [i, p] of [draft, live].entries()) {
      await driver.exec("INSERT INTO cms_page_terms (id, pageId, termId) VALUES (?, ?, ?)", [`3333333${i}-3333-4333-8333-333333333333`, p.id, term]);
    }
    const listed = await call("listPagesByTerm", ed, { taxonomy: "topic", term: "news" });
    expect(listed.map((p: any) => p.slug)).toEqual(["live-t"]);
  });
});

describe("a scheduled publish publishes what the reviewer scheduled", () => {
  test("an editor's write after scheduling does not go live with the schedule", async () => {
    const { mk, call, enqueued } = await setup();
    const ed = mk(EDITOR), sys = mk(null, true);
    const { page, block } = await basePage(call, ed, "promo", "COPY-REVIEWER-SAW");
    await call("schedulePage", mk(REVIEWER), { pageId: page.id, publishAt: Date.now() + 5000 });
    await call("updateBlock", ed, { blockId: block.id, fields: { body: "COPY-NO-REVIEWER-SAW" } });
    await cmsTasks["cms:publish"](sys as never, enqueued.find((t) => t.kind === "cms:publish")!.payload);
    const pub = await call("getPage", mk(null), { slug: "promo" });
    expect(pub.regions.main[0].fields.body).toBe("COPY-REVIEWER-SAW");
  });

  test("a stale expectedContentHash refuses the schedule", async () => {
    const { mk, call } = await setup();
    const ed = mk(EDITOR);
    const { page } = await basePage(call, ed, "promo2", "x");
    await expect(call("schedulePage", mk(REVIEWER), { pageId: page.id, publishAt: Date.now() + 5000, expectedContentHash: "0".repeat(64) })).rejects.toThrow(/changed since you reviewed/);
  });

  test("a scheduled publish of a trashed page publishes nothing", async () => {
    const { mk, call, enqueued } = await setup();
    const ed = mk(EDITOR), sys = mk(null, true);
    const { page } = await basePage(call, ed, "trashed-sched", "x");
    await call("schedulePage", mk(REVIEWER), { pageId: page.id, publishAt: Date.now() });
    await call("deletePage", ed, { pageId: page.id });
    await cmsTasks["cms:publish"](sys as never, enqueued.find((t) => t.kind === "cms:publish")!.payload);
    const row = (await sys.db.find({ from: "cms_pages", where: { id: page.id }, limit: 1 }))[0] as any;
    expect(row.status).not.toBe("published");
  });
});

describe("approve is bound to the content the reviewer saw", () => {
  test("an edit made while the page sat in review is refused at approval", async () => {
    const { mk, call } = await setup();
    const ed = mk(EDITOR), rev = mk(REVIEWER);
    const { page, block } = await basePage(call, ed, "rv", "IN-REVIEW-V1");
    await call("submitForReview", ed, { pageId: page.id });
    const seen = await call("getPage", rev, { slug: "rv", preview: true });
    expect(typeof seen.contentHash).toBe("string");
    await call("updateBlock", ed, { blockId: block.id, fields: { body: "IN-REVIEW-V2" } });
    await expect(call("approve", rev, { pageId: page.id, expectedContentHash: seen.contentHash })).rejects.toThrow(/changed since you reviewed/);
    await expect(call("approve", rev, { pageId: page.id })).rejects.toThrow(/expectedContentHash is required/);
    const now = await call("getPage", rev, { slug: "rv", preview: true });
    const ok = await call("approve", rev, { pageId: page.id, expectedContentHash: now.contentHash });
    expect(ok.page.status).toBe("published");
    expect((await call("getPage", mk(null), { slug: "rv" })).regions.main[0].fields.body).toBe("IN-REVIEW-V2");
  });
});

describe("a scheduled takedown survives trash and restore", () => {
  test("restore keeps the takedown, and it still archives the page", async () => {
    const { mk, call, enqueued } = await setup();
    const ed = mk(EDITOR), rev = mk(REVIEWER), sys = mk(null, true);
    const { page } = await basePage(call, ed, "sale", "X");
    await call("publishPage", rev, { pageId: page.id });
    const now = Date.now();
    await call("schedulePage", rev, { pageId: page.id, publishAt: now, unpublishAt: now + 1000 });
    await cmsTasks["cms:publish"](sys as never, enqueued.find((t) => t.kind === "cms:publish")!.payload);
    await call("deletePage", ed, { pageId: page.id });
    const restored = await call("restorePage", ed, { pageId: page.id });
    expect(restored.scheduleCleared).toBe(false);
    await cmsTasks["cms:unpublish"](sys as never, enqueued.find((t) => t.kind === "cms:unpublish")!.payload);
    await expect(call("getPage", mk(null), { slug: "sale" })).rejects.toThrow(/not found/);
  });

  test("a takedown that fires while the page is trashed still archives it", async () => {
    const { mk, call, enqueued } = await setup();
    const ed = mk(EDITOR), rev = mk(REVIEWER), sys = mk(null, true);
    const { page } = await basePage(call, ed, "sale2", "X");
    await call("publishPage", rev, { pageId: page.id });
    await call("schedulePage", rev, { pageId: page.id, publishAt: Date.now() + 10_000, unpublishAt: Date.now() + 20_000 });
    await call("deletePage", ed, { pageId: page.id });
    await cmsTasks["cms:unpublish"](sys as never, enqueued.find((t) => t.kind === "cms:unpublish")!.payload);
    await call("restorePage", ed, { pageId: page.id });
    await expect(call("getPage", mk(null), { slug: "sale2" })).rejects.toThrow(/not found/);
  });

  test("a publish that came due while trashed is dropped on restore, and SAID so", async () => {
    const { mk, call } = await setup();
    const ed = mk(EDITOR);
    const { page } = await basePage(call, ed, "missed", "X");
    await call("schedulePage", mk(REVIEWER), { pageId: page.id, publishAt: Date.now() - 1000 });
    await call("deletePage", ed, { pageId: page.id });
    const restored = await call("restorePage", ed, { pageId: page.id });
    expect(restored.scheduleCleared).toBe(true);
  });
});

describe("cmsBootstrap checks option sources like collections do", () => {
  const bt = { slug: "promo", name: "Promo", fieldsSchema: [{ name: "campaign", label: "Campaign", type: "select", optionsFrom: "lookupCampaigns" }] } as never;

  test("an undeclared source fails at construction, naming the type and the source", () => {
    expect(() => cmsBootstrap({ blockTypes: [bt] }, { optionSources: {} })).toThrow(/promo[\s\S]*lookupCampaigns/);
  });

  test("a declared source passes", () => {
    expect(() => cmsBootstrap({ blockTypes: [bt] }, { optionSources: { lookupCampaigns: query(async () => []) } })).not.toThrow();
  });

  test("without optionSources it boots, but says which sources it could not check", () => {
    const warned: string[] = [];
    const orig = console.warn;
    console.warn = (m: unknown) => void warned.push(String(m));
    try {
      expect(() => cmsBootstrap({ blockTypes: [bt] })).not.toThrow();
    } finally {
      console.warn = orig;
    }
    expect(warned.some((w) => w.includes("lookupCampaigns"))).toBe(true);
  });
});

describe("countMedia counts what listMedia lists", () => {
  test("per kind and overall, trash excluded, an unknown kind refused", async () => {
    const { mk, call, driver } = await setup();
    // A legacy row with no projected `contentType` belongs to `other`, as `listMedia` files it.
    const rows: [string, string | null][] = [["1", "image/png"], ["2", "image/jpeg"], ["3", "video/mp4"], ["4", "application/pdf"], ["5", "font/woff2"], ["6", null], ["7", "image/gif"]];
    for (const [n, ct] of rows) {
      await driver.exec(`INSERT INTO "cms_media" ("id", "file", "contentType") VALUES (?, ?, ?)`, [
        `00000000-0000-4000-8000-00000000000${n}`,
        JSON.stringify({ key: `main/media/${n}`, size: 1, contentType: ct ?? "" }),
        ct,
      ]);
    }
    await call("deleteMedia", mk(EDITOR), { id: "00000000-0000-4000-8000-000000000007" });
    const ed = mk(EDITOR);
    for (const kind of [undefined, "image", "video", "audio", "document", "other"]) {
      const listed = (await call("listMedia", ed, kind ? { kind } : {})).length;
      expect(await call("countMedia", ed, kind ? { kind } : {}), String(kind)).toBe(listed);
    }
    expect(await call("countMedia", ed, {})).toBe(6);
    expect(await call("countMedia", ed, { kind: "image" })).toBe(2);
    await expect(call("countMedia", ed, { kind: "sculpture" })).rejects.toThrow(/kind must be one of/);
  });
});
