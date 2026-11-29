// The media library's view in the URL (`?view=`, docs/decisions/0001, X2) and the kind
// control's shape (`mediaKinds`).

import { describe, expect, spyOn, test } from "bun:test";
import { parseMediaView, searchWithView, viewKind } from "../packages/cms-editor/src/media-view";
import { resolveMediaKinds } from "../packages/cms-editor/src/controls";

describe("parseMediaView", () => {
  const withOverview = { overview: true, kindControl: true };
  const without = { overview: false, kindControl: true };

  test("the overview is the default when there is one, else the whole grid", () => {
    expect(parseMediaView(undefined, withOverview)).toBe("overview");
    expect(parseMediaView(undefined, without)).toBe("all");
  });

  test("all and each kind are their own views", () => {
    expect(parseMediaView("all", withOverview)).toBe("all");
    expect(parseMediaView("image", withOverview)).toBe("image");
    expect(parseMediaView("other", without)).toBe("other");
  });

  test("an overview link on a deployment without one, or anything unknown, is the default", () => {
    expect(parseMediaView("overview", without)).toBe("all");
    expect(parseMediaView("sculpture", withOverview)).toBe("overview");
    expect(parseMediaView(["image", "video"], without)).toBe("all");
  });

  test("with the kind control hidden there is only the plain grid", () => {
    expect(parseMediaView("image", { overview: true, kindControl: false })).toBe("all");
    expect(parseMediaView(undefined, { overview: true, kindControl: false })).toBe("all");
  });

  test("viewKind narrows only for a kind", () => {
    expect(viewKind("overview")).toBeNull();
    expect(viewKind("all")).toBeNull();
    expect(viewKind("video")).toBe("video");
  });
});

describe("searchWithView", () => {
  test("keeps other parameters and writes the default as nothing", () => {
    expect(searchWithView("?a=1", "image", { overview: true })).toBe("?a=1&view=image");
    expect(searchWithView("?view=image&a=1", "overview", { overview: true })).toBe("?a=1");
    expect(searchWithView("?view=image", "all", { overview: false })).toBe("");
    expect(searchWithView("", "all", { overview: true })).toBe("?view=all");
  });
});

describe("resolveMediaKinds", () => {
  test("chips by default, tabs on request, anything else warned about and chips", () => {
    expect(resolveMediaKinds(undefined)).toBe("chips");
    expect(resolveMediaKinds("tabs")).toBe("tabs");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(resolveMediaKinds("pills")).toBe("chips");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
