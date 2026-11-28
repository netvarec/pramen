// Which nav entry is lit (`NavContext.active`), including the key a page editor publishes for
// its own content type on a deployment split by type (docs/decisions/0001, X6).

import { describe, expect, test } from "bun:test";
import { activeNavKey, segmentAt } from "../packages/cms-editor/src/nav";

describe("activeNavKey", () => {
  test("an open page lights the type it published", () => {
    expect(activeNavKey("/pages/p-1", "type:news")).toBe("type:news");
  });

  test("an open page with nothing published lights Pages, as on a pooled deployment", () => {
    expect(activeNavKey("/pages/p-1", null)).toBe("pages");
  });

  test("a published key is ignored on any other path", () => {
    expect(activeNavKey("/media", "type:news")).toBe("media");
    expect(activeNavKey("/apps/events", "type:news")).toBe("app:events");
  });

  test("the route's own keys come first", () => {
    expect(activeNavKey("/types/news", "type:other")).toBe("type:news");
    expect(activeNavKey("/collections/lectures/new", null)).toBe("col:lectures");
  });

  test("slugs are decoded", () => {
    expect(segmentAt("/types/%C4%8Dl%C3%A1nky", "/types/")).toBe("články");
  });
});
