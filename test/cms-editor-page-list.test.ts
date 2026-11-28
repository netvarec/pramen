// The page list's status tabs and row menu: which statuses a tab asks the server for, what a
// `?status=` value means, and what a row's menu offers to whom.

import { describe, expect, test } from "bun:test";
import { PAGE_STATUS_TABS, pageRowActionIds, pageStatusTab, statusFilter } from "../packages/cms-editor/src/components";
import { PAGE_STATUSES } from "../packages/cms/src/index";

describe("status tabs", () => {
  test("All asks for no filter, so the request is one any server understands", () => {
    expect(statusFilter("all")).toBeUndefined();
  });

  test("Drafts covers every status that is neither on the site nor filed away", () => {
    expect(statusFilter("drafts")).toEqual(["draft", "review", "rejected"]);
    expect(statusFilter("published")).toEqual(["published"]);
    expect(statusFilter("archived")).toEqual(["archived"]);
  });

  // The rule the server review asked for: no status may fall into no tab but "All".
  test("the tabs other than All cover every status a page can hold, each exactly once", () => {
    const covered = PAGE_STATUS_TABS.flatMap((x) => (x.statuses ? [...x.statuses] : []));
    expect([...covered].sort()).toEqual([...PAGE_STATUSES].sort());
    expect(new Set(covered).size).toBe(covered.length);
  });

  test("an unknown, absent or repeated ?status= value is All", () => {
    expect(pageStatusTab("drafts")).toBe("drafts");
    expect(pageStatusTab(undefined)).toBe("all");
    expect(pageStatusTab("nope")).toBe("all");
    expect(pageStatusTab(["drafts", "archived"])).toBe("all");
  });
});

describe("row menu", () => {
  test("anyone who can see the list can open a page and its settings", () => {
    expect(pageRowActionIds({ status: "draft" }, false, true)).toEqual(["open", "settings"]);
  });

  test("an author may duplicate (on a server that can) and archive", () => {
    expect(pageRowActionIds({ status: "published" }, true, true)).toEqual(["open", "settings", "duplicate", "archive"]);
    expect(pageRowActionIds({ status: "published" }, true, false)).toEqual(["open", "settings", "archive"]);
  });

  test("an archived page offers no Archive", () => {
    expect(pageRowActionIds({ status: "archived" }, true, true)).toEqual(["open", "settings", "duplicate"]);
  });
});
