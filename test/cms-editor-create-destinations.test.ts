// What the create menu offers (`createRoutes`, docs/decisions/0001, X7): each destination is a
// screen with an intent that screen accepts, and only for a caller it would accept it from.

import { describe, expect, test } from "bun:test";
import { createRoutes, type CreateRoutesInput } from "../packages/cms-editor/src/create-destinations";
import { createI18n } from "../packages/cms-editor/src/i18n";
import type { AdminPageMeta, CollectionMeta, ContentType } from "../packages/cms-editor/src/types";

const en = () => createI18n({ locale: "en" });
const cs = () => createI18n({ locale: "cs" });

const article: ContentType = { id: "t1", name: "Article", slug: "article", labels: { newItem: "New article" } };
const event: ContentType = { id: "t2", name: "Event", slug: "event" };
const lectures = { slug: "lectures", label: "Lecture", pluralLabel: "Lectures" } as CollectionMeta;
const events: AdminPageMeta = { slug: "events", label: "Events", kind: "panel", intents: [{ name: "create", label: "New event" }] };
const report: AdminPageMeta = { slug: "report", label: "Report", kind: "blocks" };

const base: CreateRoutesInput = {
  contentTypes: [article, event],
  collections: [lectures],
  adminPages: [events, report],
  isAdmin: true,
  canEdit: true,
  cmsReady: true,
  hidePages: false,
  splitByType: true,
};

const summary = (input: CreateRoutesInput, i18n = en) =>
  createRoutes(input, i18n).map((r) => [r.id, r.kind, r.page, r.params ?? null, r.intent, r.label()]);

describe("createRoutes", () => {
  test("an admin author on a split deployment gets every kind, in order", () => {
    expect(summary(base)).toEqual([
      ["type:article", "page", "type", { slug: "article" }, "create", "New article"],
      ["type:event", "page", "type", { slug: "event" }, "create", "New event"],
      ["collection:lectures", "collection", "collection", { slug: "lectures" }, "create", "New lecture"],
      ["app:events:create", "adminPage", "admin-page", { slug: "events" }, "create", "New event"],
      ["invite", "invite", "users", null, "create", "Invite a user"],
    ]);
  });

  test("the pooled page list is one destination at home", () => {
    expect(summary({ ...base, splitByType: false }).slice(0, 2)).toEqual([
      ["pages", "page", "home", null, "create", "New page"],
      ["collection:lectures", "collection", "collection", { slug: "lectures" }, "create", "New lecture"],
    ]);
    // A single type speaks its own words there.
    expect(summary({ ...base, contentTypes: [article], splitByType: false })[0]?.[5]).toBe("New article");
  });

  test("pages are offered only to an author, once the capability probe has answered", () => {
    const pageIds = (input: CreateRoutesInput) => createRoutes(input, en).filter((r) => r.kind === "page").map((r) => r.id);
    expect(pageIds({ ...base, canEdit: false })).toEqual([]);
    // `canEdit` defaults to true before the probe answers; that default must not offer anything.
    expect(pageIds({ ...base, cmsReady: false })).toEqual([]);
    expect(pageIds({ ...base, contentTypes: null })).toEqual([]);
    expect(pageIds({ ...base, hidePages: true })).toEqual([]);
  });

  test("invite only for an admin, admin intents only as the server listed them", () => {
    const ids = createRoutes({ ...base, isAdmin: false, adminPages: [report] }, en).map((r) => r.id);
    expect(ids).not.toContain("invite");
    expect(ids.some((id) => id.startsWith("app:"))).toBe(false);
  });

  test("labels follow the language at render", () => {
    expect(summary(base, cs).map((r) => r[5])).toEqual(["New article", "Nový obsah: event", "Nový záznam: lecture", "New event", "Pozvat uživatele"]);
  });
});
