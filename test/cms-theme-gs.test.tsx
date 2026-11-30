// @pramen/cms-theme-gs: the Graphic Standard theme's behaviour, without a browser.
//
// Ported from the deployment the theme was lifted out of (praha-sportovni's
// `src/admin/gs/*.test.ts`), minus what was that project's own: its events panel and its venue
// statistics are now a project-side COMPOSITION over the theme, and the tests for that pattern
// are here too, because "a project can wrap the GS nav and the GS dashboard" is a promise the
// theme makes. The bundle half (every slot lands in a real build against podoba 0.0.42) is in
// `cms-theme-gs-host-build.test.ts`.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { configureI18n } from "@pramen/cms-editor/i18n";
import type { CreateDestination, HomeScreenProps, Media, NavContext, NavSection } from "@pramen/cms-editor/slots";
import { buildNav, navSections } from "../packages/cms-editor/src/nav";
import { DEFAULT_CAPABILITIES, type AdminPageMeta, type ContentType, type RpcInput } from "../packages/cms-editor/src/types";
import { EDITOR_SLOTS } from "../packages/cms-editor/src/build-editor";
import { gsEditor, GS_SLOTS, GS_STYLESHEET, GS_UNTHEMED_SLOTS } from "../packages/cms-theme-gs/src/build";
import { gsAdmin } from "../packages/cms-theme-gs/src/config.js";
import { cs, en } from "../packages/cms-theme-gs/src/copy";
import { allPages, loadCollectionStat, loadContentTypeStat, loadMediaStat } from "../packages/cms-theme-gs/src/dashboard-data";
import { AccountMenu } from "../packages/cms-theme-gs/src/account";
import { DetailHeader } from "../packages/cms-theme-gs/src/detail-header";
import { createHomeScreen, HomeScreen } from "../packages/cms-theme-gs/src/home";
import { MediaGrid, MediaLibraryEmpty } from "../packages/cms-theme-gs/src/media-grid";
import { composeNav, gsAccountMenu, gsNavHooks, gsTransformNav, navHooks, type NavStep } from "../packages/cms-theme-gs/src/nav";
import { PageHeader } from "../packages/cms-theme-gs/src/page-header";
import { kindFooter, mediaOverview, OVERVIEW_KINDS, summaryFile, summaryTitle } from "../packages/cms-theme-gs/src/media-overview";
import { CreateMenuBody, createGroup } from "../packages/cms-theme-gs/src/create-menu";
import { newEntryLabel, TypeOverview } from "../packages/cms-theme-gs/src/type-overview";
import { formatSize, pendingOf, UploadList, type UploadItem } from "../packages/cms-theme-gs/src/media-upload";

// The theme's podoba (0.0.42), the one its components import: the repo root has none, and the
// editor pins an older one. `PageHeader` recognises the editor's buttons by identity, so the
// test has to hand it the same `Button`.
const { Button } = (await import(Bun.resolveSync("@podoba/react", resolve(import.meta.dir, "../packages/cms-theme-gs")))) as typeof import("@podoba/react");

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
  configureI18n({ locale: "cs" });
});
afterEach(() => {
  warn.mockRestore();
  configureI18n({});
});

// --- copy ------------------------------------------------------------------------------------

describe("the theme's copy", () => {
  test("Czech has every English key, and English every Czech one", () => {
    expect(Object.keys(cs).sort()).toEqual(Object.keys(en).sort());
  });

  test("every Czech plural covers the categories Czech uses", () => {
    const plurals = Object.entries(cs).filter((entry): entry is [string, { other: string }] => entry[1] instanceof Object);
    expect(plurals.length).toBeGreaterThan(0);
    for (const [key, value] of plurals) expect(Object.keys(value).sort(), key).toEqual(["few", "many", "one", "other"]);
  });

  test("no em dash anywhere, in either language", () => {
    for (const catalog of [en, cs]) {
      for (const value of Object.values(catalog)) {
        expect(JSON.stringify(value)).not.toContain("\u2014");
      }
    }
  });
});

// --- nav -------------------------------------------------------------------------------------

const TYPES: ContentType[] = [
  { id: "t-page", name: "Stránky", slug: "page" },
  { id: "t-akce", name: "Akce", slug: "akce" },
];
const EVENTS_PANEL: AdminPageMeta = { slug: "akce", label: "Akce · sportoviště a časy", kind: "panel" };
const VENUES_PANEL: AdminPageMeta = { slug: "sportoviste", label: "Sportoviště · viditelnost", kind: "panel" };

/** The nav the editor builds for an admin who may author the schema, on a deployment split by
 * content type with two custom panels: the shape the theme was lifted from. */
function builtNav(isAdmin = true, adminPages: AdminPageMeta[] = [EVENTS_PANEL, VENUES_PANEL]): NavSection[] {
  return navSections(
    buildNav({
      collections: [],
      adminPages,
      contentTypes: TYPES,
      cms: { ...DEFAULT_CAPABILITIES, pagesByType: true, canEdit: true },
      hidePages: false,
      splitByType: true,
      isAdmin,
      extraNav: [],
    }),
  );
}
const context = (sections: NavSection[], active = ""): NavContext => ({ sections, active, isAdmin: true, me: null });
const keys = (sections: NavSection[]) => sections.map((s) => s.entries.map((e) => e.key));

describe("gsTransformNav", () => {
  test("drops the schema editor and account settings from the bar, and moves Users into the first group", () => {
    const sections = builtNav();
    const out = gsTransformNav(context(sections, "users"));
    const flat = keys(out.sections).flat();
    expect(flat).not.toContain("types");
    expect(flat).not.toContain("settings");
    // Users closes the first group, after the editorial entries in the editor's own order.
    expect(keys(out.sections)[0]?.at(-1)).toBe("users");
    expect(flat.filter((k) => k === "users")).toHaveLength(1);
    expect(out.active).toBe("users");
  });

  test("drops a group left empty, so the topbar never renders a dead dropdown", () => {
    // "System" held types, users and settings; all three are gone from it.
    const out = gsTransformNav(context(builtNav()));
    expect(out.sections.every((s) => s.entries.length > 0)).toBe(true);
    expect(out.sections.map((s) => s.id)).not.toContain("system");
  });

  test("does not invent Users for a session that is not an admin", () => {
    const flat = keys(gsTransformNav(context(builtNav(false))).sections).flat();
    expect(flat).not.toContain("users");
  });

  test("returns new objects and leaves the editor's nav alone", () => {
    const sections = builtNav();
    const before = JSON.stringify(sections);
    gsTransformNav(context(sections));
    expect(JSON.stringify(sections)).toBe(before);
  });

  test("the slot export is the GS hooks", () => {
    expect(navHooks).toBe(gsNavHooks);
    expect(navHooks.transformNav).toBe(gsTransformNav);
  });
});

describe("the account menu", () => {
  test('offers "Content structure" to the sessions that had the schema entry, in the editor\'s language', () => {
    expect(gsAccountMenu()).toEqual([{ label: "Struktura obsahu", page: "schema", icon: "types", requiresNav: "types" }]);
    configureI18n({ locale: "en" });
    expect(gsAccountMenu()[0]?.label).toBe("Content structure");
    // A getter on the hooks, so the label follows the language configured at render time.
    expect(gsNavHooks.accountMenu?.[0]?.label).toBe("Content structure");
  });
});

describe("composing the GS nav with a project's own step", () => {
  // praha-sportovni's rule, which stays in praha: its events panel replaces the events content
  // type in the nav (with a shorter label), and the type's route lights the panel. Written as a
  // project would write it, and run BEFORE the GS step.
  const events: NavStep = ({ sections, active }) => {
    const panel = sections.some((s) => s.entries.some((e) => e.key === "app:akce"));
    if (!panel) return { sections, active };
    return {
      sections: sections.map((s) => ({
        ...s,
        entries: s.entries
          .filter((e) => e.key !== "type:akce")
          .map((e) => (e.kind === "route" && e.key === "app:akce" ? { ...e, label: "Akce" } : e)),
      })),
      active: active === "type:akce" ? "app:akce" : active,
    };
  };
  const transform = composeNav(events, gsTransformNav);

  test("both steps apply, in order, and the highlight moves with the project's step", () => {
    const out = transform(context(builtNav(), "type:akce"));
    const flat = keys(out.sections).flat();
    expect(flat).not.toContain("type:akce");
    expect(flat).not.toContain("types");
    expect(flat).toContain("app:akce");
    expect(out.active).toBe("app:akce");
    const panel = out.sections.flatMap((s) => s.entries).find((e) => e.key === "app:akce");
    expect(panel?.kind === "route" ? panel.label : null).toBe("Akce");
  });

  test("without the panel the content type stays reachable", () => {
    const flat = keys(transform(context(builtNav(true, []), "type:akce")).sections).flat();
    expect(flat).toContain("type:akce");
  });
});

// --- dashboard data --------------------------------------------------------------------------

function apiWith<T>(fn: (name: string, input?: RpcInput) => Promise<T>) {
  return { call: fn as <R>(name: string, input?: RpcInput) => Promise<R> };
}

describe("dashboard statistics", () => {
  test("content statistics page through the whole list and split published from drafts", async () => {
    const calls: RpcInput[] = [];
    const api = apiWith(async (_name, input) => {
      calls.push(input ?? {});
      const offset = Number(input?.offset ?? 0);
      return offset === 0 ? Array.from({ length: 500 }, (_, i) => ({ status: i % 3 === 0 ? "published" : "draft" })) : [{ status: "published" }];
    });
    const stat = await loadContentTypeStat(api, "article");
    expect(stat).toEqual({ value: 501, label: "záznamů celkem", detail: "Publikováno 168 · v konceptu 333" });
    expect(calls.map((input) => input.offset)).toEqual([0, 500]);
    expect(calls[0]).toMatchObject({ contentType: "article", limit: 500, select: ["status"] });
  });

  test("media statistics use the API's maximum batch and count the final partial page", async () => {
    const offsets: unknown[] = [];
    const api = apiWith(async (_name, input) => {
      offsets.push(input?.offset);
      return Number(input?.offset) === 0 ? Array.from({ length: 200 }, () => ({})) : [{}, {}];
    });
    expect(await loadMediaStat(api)).toEqual({ value: 202, label: "souborů v knihovně", detail: "Obrázky a dokumenty" });
    expect(offsets).toEqual([0, 200]);
  });

  const meta = (supports: string[] | undefined, fields: string[] = ["title"]) => ({
    slug: "clubs",
    idField: "id",
    labels: null,
    fields: fields.map((name) => ({ name, type: "text" as const })),
    ...(supports ? { supports: supports as ("drafts" | "revisions")[] } : {}),
  });

  test("a collection with drafts splits published from drafts, reading only `status`", async () => {
    const calls: RpcInput[] = [];
    const api = apiWith(async (name, input) => {
      expect(name).toBe("collectionList");
      calls.push(input ?? {});
      return [{ status: "published" }, { status: "draft" }];
    });
    expect(await loadCollectionStat(api, meta(["drafts", "revisions"]))).toEqual({ value: 2, label: "záznamy celkem", detail: "Publikováno 1 · v konceptu 1" });
    expect(calls[0]).toEqual({ collection: "clubs", limit: 500, offset: 0, select: ["status"] });
  });

  test("a collection without drafts is counted by its id and says it has no publish step", async () => {
    // A plain table's rows carry no status, so the split read "Publikováno 0 · v konceptu 0"
    // under a tile of rows that are all current. The line claims nothing about the website:
    // whether the rows are public is the app's ACL.
    const calls: RpcInput[] = [];
    const api = apiWith(async (_name, input) => {
      calls.push(input ?? {});
      return [{ id: 1 }, { id: 2 }, { id: 3 }];
    });
    expect(await loadCollectionStat(api, meta(["revisions"]))).toEqual({
      value: 3,
      label: "záznamy celkem",
      detail: "Bez konceptů, uložené změny platí hned",
    });
    expect(calls[0]).toMatchObject({ select: ["id"] });
  });

  test("a collection's own status field keeps the split when it holds published / draft", async () => {
    const own = apiWith(async () => [{ status: "published" }, { status: "draft" }, { status: "draft" }]);
    expect((await loadCollectionStat(own, meta([], ["title", "status"]))).detail).toBe("Publikováno 1 · v konceptu 2");
    // Its own status with other values is not a publish workflow.
    const other = apiWith(async () => [{ status: "active" }, { status: "archived" }]);
    expect((await loadCollectionStat(other, meta([], ["title", "status"]))).detail).toBe("Bez konceptů, uložené změny platí hned");
  });

  test("a bare slug is looked up, so a hand-wired tile gets the same answer", async () => {
    const names: string[] = [];
    const api = apiWith(async (name, input) => {
      names.push(name);
      if (name === "listCollections") return [meta([])];
      expect(input).toMatchObject({ collection: "clubs", select: ["id"] });
      return [{ id: 1 }];
    });
    expect((await loadCollectionStat(api, "clubs")).detail).toBe("Bez konceptů, uložené změny platí hned");
    expect(names).toEqual(["listCollections", "collectionList"]);
    await expect(loadCollectionStat(api, "missing")).rejects.toThrow("no collection 'missing'");
  });

  test("a meta without `supports` (an older server) reads whole rows and decides from them", async () => {
    const calls: RpcInput[] = [];
    const api = apiWith(async (_name, input) => {
      calls.push(input ?? {});
      return [{ id: 1, status: "published" }, { id: 2, status: "draft" }];
    });
    expect((await loadCollectionStat(api, meta(undefined))).detail).toBe("Publikováno 1 · v konceptu 1");
    expect(calls[0]).not.toHaveProperty("select");
  });

  test("the noun agrees with the number, by the language's plural rules", async () => {
    // The dashboard this came from once said "1 záznamů celkem" and "3 souborů v knihovně":
    // one fixed genitive for every count.
    const pages = (n: number) => apiWith(async () => Array.from({ length: n }, () => ({ status: "published" })));
    expect((await loadContentTypeStat(pages(1), "page")).label).toBe("záznam celkem");
    expect((await loadContentTypeStat(pages(3), "page")).label).toBe("záznamy celkem");
    expect((await loadContentTypeStat(pages(7), "page")).label).toBe("záznamů celkem");
    expect((await loadContentTypeStat(pages(0), "page")).label).toBe("záznamů celkem");
    const media = (n: number) => apiWith(async () => Array.from({ length: n }, () => ({})));
    expect((await loadMediaStat(media(1))).label).toBe("soubor v knihovně");
    expect((await loadMediaStat(media(3))).label).toBe("soubory v knihovně");
    configureI18n({ locale: "en" });
    expect((await loadMediaStat(media(1))).label).toBe("file in the library");
    expect((await loadMediaStat(media(9))).label).toBe("files in the library");
  });

  test("a type's own nouns (`labels.count`) replace the generic ones", async () => {
    const api = apiWith(async () => [{ status: "published" }, { status: "published" }]);
    const labels = { count: { one: "článek", few: "články", many: "článku", other: "článků" } };
    expect((await loadContentTypeStat(api, "article", labels)).label).toBe("články");
  });

  test("allPages stops on the first short page", async () => {
    const seen: number[] = [];
    const rows = await allPages(async (offset, limit) => { seen.push(offset); return offset < 20 ? Array.from({ length: limit }, () => offset) : []; }, 10);
    expect(rows).toHaveLength(20);
    expect(seen).toEqual([0, 10, 20]);
  });
});

// --- components, rendered to markup ----------------------------------------------------------

const NO_FETCH = { call: async () => { throw new Error("SSR must not fetch"); }, resolve: (p: string) => p };

function homeProps(over: Partial<HomeScreenProps> = {}): HomeScreenProps {
  return {
    api: NO_FETCH,
    basePath: "/cms",
    contentTypes: [{ id: "t-akce", slug: "akce", name: "Akce" }],
    collections: [],
    adminPages: [VENUES_PANEL],
    isAdmin: true,
    cms: { ...DEFAULT_CAPABILITIES, pagesByType: true },
    landing: { kind: "type", slug: "akce" },
    goToLanding: () => {},
    pageList: null,
    href: (page, params) => `/cms/${page}${params?.slug ? `/${params.slug}` : ""}`,
    navigate: () => {},
    onError: () => {},
    ...over,
  };
}

describe("HomeScreen", () => {
  test("links every section through the editor's `href`, and only the sections the session has", () => {
    const html = renderToStaticMarkup(<HomeScreen {...homeProps()} />);
    expect(html).toContain('href="/cms/type/akce"');
    expect(html).toContain('href="/cms/admin-page/sportoviste"');
    expect(html).toContain('href="/cms/media"');
    expect(html).not.toContain("/users");
    expect(html).not.toContain("/settings");
    expect(html).toContain("Vítejte zpět");
    expect(html).toContain("Správa obsahu");
  });

  test("an unloaded statistic never claims zero", () => {
    const html = renderToStaticMarkup(<HomeScreen {...homeProps()} />);
    expect(html).toContain("Načítám aktuální čísla…");
    expect(html).not.toContain(">0<");
  });

  test("where the pooled page list is the home screen, it is rendered under the tiles", () => {
    // On a one-content-type deployment the nav's "Pages" entry points at `/`; without this the
    // entry would lead to the dashboard and the list would be one tile-click away at best.
    const list = <p>pooled-page-list</p>;
    expect(renderToStaticMarkup(<HomeScreen {...homeProps({ landing: { kind: "pages" }, pageList: list })} />)).toContain("pooled-page-list");
    expect(renderToStaticMarkup(<HomeScreen {...homeProps({ pageList: list })} />)).not.toContain("pooled-page-list");
  });

  test("with a create menu, the dashboard's Start action is described by the menu's hint", () => {
    const html = renderToStaticMarkup(<HomeScreen {...homeProps({ openCreateMenu: () => {} })} />);
    const describedBy = /<button[^>]*aria-describedby="([^"]+)"/.exec(html)?.[1];
    expect(describedBy).toBeDefined();
    expect(html).toMatch(new RegExp(`<span id="${describedBy}"[^>]*>[^<]*Shift\\+F10`));
    expect(html).toMatch(/title="[^"]*Shift\+F10[^"]*"/);
    expect(renderToStaticMarkup(<HomeScreen {...homeProps()} />)).not.toContain("Shift+F10");
  });

  test("a collections-only deployment gets no page-list tiles", () => {
    const html = renderToStaticMarkup(<HomeScreen {...homeProps({ landing: { kind: "collection", slug: "clubs" }, collections: [{ slug: "clubs", label: "Klub", pluralLabel: "Kluby", fields: [] }] })} />);
    expect(html).not.toContain('href="/cms/type/akce"');
    expect(html).toContain('href="/cms/collection/clubs"');
  });

  test("a project composes its own sections and title (praha's events panel replacing the type)", () => {
    const Home = createHomeScreen({
      title: "Praha sportovní",
      sections: (sections, { adminPages }) => {
        const panel = adminPages.some((p) => p.slug === "akce");
        return sections
          .filter((s) => !(panel && s.key === "type:akce"))
          .map((s) => (s.key === "app:akce" ? { ...s, label: "Akce", stat: (api) => loadContentTypeStat(api, "akce") } : s));
      },
    });
    const html = renderToStaticMarkup(<Home {...homeProps({ adminPages: [EVENTS_PANEL, VENUES_PANEL] })} />);
    expect(html).toContain("Praha sportovní");
    expect(html).toContain('href="/cms/admin-page/akce"');
    expect(html).not.toContain('href="/cms/type/akce"');
    // The panel tile got a stat, so it is loading rather than showing its description.
    expect(html.split("Načítám aktuální čísla…").length - 1).toBe(2);
  });
});

describe("PageHeader", () => {
  test("puts the editor's own action in the pill and says the screen's state as given", () => {
    const html = renderToStaticMarkup(<PageHeader lead="Stránky" em="3 stránky"><Button>+ Nová stránka</Button></PageHeader>);
    expect(html).toContain("Stránky");
    expect(html).toContain("3 stránky");
    expect(html).toContain("+ Nová stránka");
    expect(html).toContain("vytvořit");
    // The editor's button, restyled as GS's pill action rather than replaced.
    expect(html).toContain("bg-surface-inverted");
  });

  test("the media header keeps the native upload input and the disabled state", () => {
    const html = renderToStaticMarkup(
      <PageHeader lead="Média" em="Zatím žádné">
        <input type="file" multiple hidden disabled />
        <Button isDisabled>Nahrávám…</Button>
      </PageHeader>,
    );
    expect(html).toContain('type="file"');
    expect(html).toContain('multiple=""');
    expect(html).toContain("disabled");
    expect(html).toContain("Nahrát média");
    expect(html).toContain("Zatím žádné");
  });

  test("Users gets its own sentence, by the editor's word for the screen", () => {
    const html = renderToStaticMarkup(<PageHeader lead="Uživatelé" em="1 účet"><Button>+ Pozvat</Button></PageHeader>);
    expect(html).toContain("kolegy");
  });

  test("a screen without an action has no pill", () => {
    const html = renderToStaticMarkup(<PageHeader lead="Nastavení" em="pramen@local" />);
    expect(html).not.toContain("vytvořit");
  });

  test("with a create menu, the pill says how to open it from its action", () => {
    const html = renderToStaticMarkup(<PageHeader lead="Stránky" em="3 stránky" openCreateMenu={() => {}}><Button>+ Nová stránka</Button></PageHeader>);
    expect(html).toContain("+ Nová stránka");
    // A tooltip for a mouse, on a wrapper (react-aria's Button drops `title`).
    expect(html).toMatch(/title="[^"]*Shift\+F10[^"]*"/);
    // The action is described by the hint itself, not by a stray span nothing points at.
    const describedBy = /<button[^>]*aria-describedby="([^"]+)"/.exec(html)?.[1];
    expect(describedBy).toBeDefined();
    expect(html).toMatch(new RegExp(`<span id="${describedBy}"[^>]*>[^<]*Shift\\+F10`));
  });

  test("without a create menu, nothing mentions one", () => {
    const html = renderToStaticMarkup(<PageHeader lead="Stránky" em="3 stránky"><Button>+ Nová stránka</Button></PageHeader>);
    expect(html).not.toContain("Shift+F10");
  });

  test("a screen without an action still opens the create menu, by a visible button", () => {
    const html = renderToStaticMarkup(<PageHeader lead="Nastavení" em="pramen@local" openCreateMenu={() => {}} />);
    expect(html).toContain(">Vytvořit<");
    expect(html).toContain('aria-haspopup="dialog"');
  });
});

describe("TypeOverview", () => {
  const type: ContentType = { id: "t-article", name: "Články", slug: "article" };
  const href = (page: string, params?: Record<string, string>, opts?: { intent?: string }) => `/cms/${page}/${params?.slug ?? ""}${opts?.intent ? `?intent=${opts.intent}` : ""}`;
  const props = { contentType: type, onStatus: () => {}, href, navigate: () => {}, createHref: "/cms/type/article?intent=create" };

  test("a caller who may not author (no `createHref`) gets no new-entry tile", () => {
    const { createHref: _omit, ...reader } = props;
    const html = renderToStaticMarkup(<TypeOverview {...reader} statuses={["published"]} />);
    expect(html).not.toContain("intent=create");
    expect(html).toContain("Publikované");
  });

  test("the whole list, a new entry by a real link with the create intent, and a tile per status the server filters by", () => {
    const html = renderToStaticMarkup(<TypeOverview {...props} statuses={["published", "drafts", "archived"]} />);
    expect(html).toContain("Články");
    expect(html).toContain('href="/cms/type/article?intent=create"');
    expect(html).toContain("Publikované");
    expect(html).toContain("Koncepty");
    expect(html).toContain("Archivované");
  });

  test("without status filtering on the server, no status tile (it would land on the whole list)", () => {
    const html = renderToStaticMarkup(<TypeOverview {...props} statuses={[]} />);
    expect(html).toContain('href="/cms/type/article?intent=create"');
    expect(html).not.toContain("Publikované");
  });

  test("the new-entry tile speaks the type's declared words, else the editor's", () => {
    const t = (_key: "createMenu.pageOf", vars: { lower: string }) => `Nový obsah: ${vars.lower}`;
    expect(newEntryLabel({ ...type, labels: { newItem: "Nový článek" } }, t)).toBe("Nový článek");
    expect(newEntryLabel(type, t)).toBe("Nový obsah: články");
    // Labels arrive as JSON: anything but a non-empty string falls back.
    expect(newEntryLabel({ ...type, labels: { newItem: 5 as unknown as string } }, t)).toBe("Nový obsah: články");
    expect(newEntryLabel({ ...type, labels: { newItem: "  " } }, t)).toBe("Nový obsah: články");
  });
});

describe("CreateMenu", () => {
  const destination = (id: string, kind: CreateDestination["kind"], label: string): CreateDestination => ({ id, kind, label: () => label, href: `/__admin/${id}?intent=create`, go: () => true });

  test("site content comes first, everything else (an unknown kind included) under quick actions", () => {
    expect(createGroup("page")).toBe("content");
    expect(createGroup("collection")).toBe("content");
    for (const kind of ["adminPage", "invite", "upload", "source", "somethingNew"]) expect(createGroup(kind)).toBe("quick");
    const html = renderToStaticMarkup(
      <CreateMenuBody destinations={[destination("invite", "invite", "Pozvat kolegu"), destination("type:article", "page", "Nový článek"), destination("x", "somethingNew", "Něco dalšího")]} />,
    );
    expect(html.indexOf("Obsah webu")).toBeLessThan(html.indexOf("Rychlé akce"));
    expect(html.indexOf("Nový článek")).toBeLessThan(html.indexOf("Pozvat kolegu"));
    expect(html).toContain("Něco dalšího");
  });

  test("every card is a real link to the destination's href", () => {
    const html = renderToStaticMarkup(<CreateMenuBody destinations={[destination("type:article", "page", "Nový článek")]} />);
    expect(html).toContain('href="/__admin/type:article?intent=create"');
  });

  test("an empty group is not drawn", () => {
    const html = renderToStaticMarkup(<CreateMenuBody destinations={[destination("invite", "invite", "Pozvat kolegu")]} />);
    expect(html).not.toContain("Obsah webu");
    expect(html).toContain("Rychlé akce");
  });
});

describe("DetailHeader", () => {
  test("the way back is a real link to the list, above the title", () => {
    const html = renderToStaticMarkup(<DetailHeader title="O nás" parent="Stránky" href="/cms/types/page" onBack={() => {}}><span>/o-nas</span></DetailHeader>);
    expect(html).toContain('href="/cms/types/page"');
    expect(html.indexOf("Stránky")).toBeLessThan(html.indexOf("O nás"));
    expect(html).toContain("/o-nas");
  });
});

describe("AccountMenu", () => {
  const render = (me: Parameters<typeof AccountMenu>[0]["me"]) =>
    renderToStaticMarkup(<AccountMenu me={me} theme="light" compact items={[]} onTheme={() => {}} onSettings={() => true} onSignOut={() => true} />);

  test("shows the picture the provider sent, at GS's avatar size", () => {
    const html = render({ userId: "ada@acme.com", profile: { name: "Ada", picture: "https://auth.example.com/a.svg" } });
    expect(html).toContain('src="https://auth.example.com/a.svg"');
    expect(html).toContain("Ada");
  });

  test("without a profile it names the account key", () => {
    const html = render({ userId: "ada@acme.com" });
    expect(html).toContain("ada@acme.com");
    expect(html).not.toContain("<img");
  });
});

describe("the upload dialog", () => {
  const file = (name: string, size: number) => new File([new Uint8Array(size)], name, { type: "image/png" });
  const items: UploadItem[] = [
    { id: 1, file: file("a.png", 2048), status: "done" },
    { id: 2, file: file("b.png", 10), status: "failed", error: "Soubor je příliš velký" },
    { id: 3, file: file("c.png", 10), status: "waiting" },
    { id: 4, file: file("d.png", 10), status: "uploading" },
  ];

  test("only what is not uploaded yet is sent again, in the order chosen", () => {
    expect(pendingOf(items).map((item) => item.id)).toEqual([2, 3]);
  });

  test("every file shows its size and state, and a failed one the server's message", () => {
    const html = renderToStaticMarkup(<UploadList items={items} />);
    expect(html).toContain("a.png");
    expect(html).toContain("2 KB");
    expect(html).toContain("Nahráno");
    expect(html).toContain("Selhalo");
    expect(html).toContain("Soubor je příliš velký");
    expect(html).toContain("Čeká");
    expect(html).toContain("Nahrávám…");
  });

  test("a file can be removed before it is sent, never after, and not while the queue runs", () => {
    const html = renderToStaticMarkup(<UploadList items={items} onRemove={() => {}} />);
    expect(html).not.toContain("Odebrat a.png");
    expect(html).toContain("Odebrat b.png");
    expect(html).toContain("Odebrat c.png");
    // The dialog passes no `onRemove` while uploading.
    expect(renderToStaticMarkup(<UploadList items={items} />)).not.toContain("Odebrat");
  });

  test("sizes read in the editor's language", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1536)).toBe("2 KB");
    expect(formatSize(2.5 * 1024 * 1024)).toBe("2,5 MB");
    // Just under a megabyte rounds to 1024 KB, which reads as a megabyte.
    expect(formatSize(1_048_064)).toBe("1 MB");
  });
});

describe("the media summary", () => {
  const media = (over: Partial<Media> = {}): Media => ({ id: "m1", file: { key: "main/media/a.png", contentType: "image/png", filename: "a.png" }, ...over });

  test("the slot carries its label, in the editor's language", () => {
    expect(mediaOverview.label()).toBe("Souhrn");
    expect(OVERVIEW_KINDS).toEqual(["image", "video", "audio", "document"]);
  });

  test("the summary says a number only when the server counted, and agrees with it in Czech", () => {
    expect(renderToStaticMarkup(<>{summaryTitle(null)}</>)).not.toMatch(/\d/);
    expect(renderToStaticMarkup(<>{summaryTitle(3)}</>)).toContain("Ve vaší knihovně jsou");
    expect(renderToStaticMarkup(<>{summaryTitle(3)}</>)).toContain("soubory");
    expect(renderToStaticMarkup(<>{summaryTitle(12)}</>)).toContain("souborů");
    expect(renderToStaticMarkup(<>{summaryTitle(0)}</>)).toContain("první soubory");
  });

  test("a kind's footer counts the others only from the server's count", () => {
    expect(kindFooter(1, false, 5)).toBe("4 další soubory");
    expect(kindFooter(1, false, 1)).toBe("Žádné další soubory");
    expect(kindFooter(2, true, null)).toBe("K dispozici jsou další soubory");
    expect(kindFooter(1, false, null)).toBe("Žádné další soubory");
    expect(kindFooter(0, false, 0)).toBe("");
  });

  test("a file is named by its alt text, else its filename, else its id", () => {
    const url = (m: Media) => `/media/${m.file.key}`;
    expect(summaryFile(media({ alt: " Hřiště " }), url)).toEqual({ name: "Hřiště", src: "/media/main/media/a.png", contentType: "image/png", filename: "a.png" });
    expect(summaryFile(media(), url).name).toBe("a.png");
    expect(summaryFile(media({ file: { key: "k" } }), url)).toEqual({ name: "m1", src: "/media/k" });
  });
});

describe("media", () => {
  test("the grid renders every tile with its name and size, and a non-image by its extension", () => {
    const tile = { id: "m1", filename: "report.pdf", size: 1024, sizeLabel: "1 KB", ext: "PDF", contentType: "application/pdf", src: null, alt: "", selected: false, onOpen: () => {} };
    const html = renderToStaticMarkup(<MediaGrid label="Knihovna médií" tiles={[tile, { ...tile, id: "m2", filename: "a.png", ext: "PNG", src: "/media/a.png", alt: "A" }]} />);
    expect(html).toContain("report.pdf");
    expect(html).toContain("1 KB");
    expect(html).toContain("PDF");
    expect(html).toContain('src="/media/a.png"');
    expect(html).toContain('loading="lazy"');
  });

  test("the empty library speaks GS's wording", () => {
    expect(renderToStaticMarkup(<MediaLibraryEmpty title="x" description="y" />)).toContain("Vaše knihovna médií je zatím prázdná");
  });
});

// --- build and config ------------------------------------------------------------------------

describe("gsEditor", () => {
  test("fills every slot the editor has but the deployment's own, with the theme's own modules", () => {
    const themed = Object.keys(EDITOR_SLOTS).filter((name) => !(GS_UNTHEMED_SLOTS as readonly string[]).includes(name)).sort();
    expect(Object.keys(GS_SLOTS).sort()).toEqual(themed);
    const { slots, styles } = gsEditor();
    expect(Object.keys(slots).sort()).toEqual(themed);
    for (const file of Object.values(slots)) expect(file).toContain("/cms-theme-gs/src/");
    expect(styles).toBeUndefined();
  });

  test("a slot the theme leaves alone takes the project's module as it is", () => {
    expect(GS_UNTHEMED_SLOTS).toEqual(["mediaSources", "mediaFile"]);
    expect(gsEditor({ slots: { mediaSources: "/project/src/admin/media-sources.ts" } }).slots.mediaSources).toBe("/project/src/admin/media-sources.ts");
    expect(gsEditor({ slots: { mediaSources: false } }).slots.mediaSources).toBeUndefined();
  });

  // The two cannot both be set (buildEditor refuses), so a project's own whole file detail
  // takes the theme's frame out, unless the project names a frame of its own too.
  test("a project's mediaFile takes the theme's mediaDetail frame out", () => {
    const own = gsEditor({ slots: { mediaFile: "/project/src/admin/media-file.tsx" } }).slots;
    expect(own.mediaFile).toBe("/project/src/admin/media-file.tsx");
    expect(own.mediaDetail).toBeUndefined();
    expect(gsEditor({}).slots.mediaDetail).toContain("/cms-theme-gs/src/");
  });

  test("a project's own module replaces one slot, and `false` gives it back to the editor", () => {
    const { slots } = gsEditor({ slots: { nav: "/project/src/admin/nav.ts", mediaGrid: false } });
    expect(slots.nav).toBe("/project/src/admin/nav.ts");
    expect(slots.mediaGrid).toBeUndefined();
    expect(slots.home).toContain("/cms-theme-gs/src/home.tsx");
  });

  test("refuses a stylesheet that does not import the theme's CSS, since the slots would render unstyled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gs-styles-"));
    try {
      const bad = join(dir, "bad.css");
      await writeFile(bad, `@import "@pramen/cms-editor/app.css";\n`);
      expect(() => gsEditor({ styles: bad })).toThrow(GS_STYLESHEET);
      const good = join(dir, "good.css");
      await writeFile(good, `@import "@pramen/cms-editor/app.css";\n@import "${GS_STYLESHEET}";\n`);
      expect(gsEditor({ styles: good }).styles).toBe(good);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the recommended admin config is the topbar, no search fields, and the media kinds as tabs (which carry the summary)", () => {
    expect(gsAdmin).toEqual({ layout: "topbar", hideControls: ["mediaSearch", "relationSearch"], mediaKinds: "tabs" });
  });
});
