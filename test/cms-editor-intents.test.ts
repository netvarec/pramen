// Create intents (docs/decisions/0001, X7): building an href with one, reading it back, and
// the URL a screen replaces to once it has acted on it.

import { describe, expect, test } from "bun:test";
import { intentFrom, intentStep, searchWithoutIntent, withIntent } from "../packages/cms-editor/src/intents";

describe("intents", () => {
  test("an intent is appended to a plain href, or to one that already has a query", () => {
    expect(withIntent("/admin/types/news", "create")).toBe("/admin/types/news?intent=create");
    expect(withIntent("/admin/types/news?status=drafts", "create")).toBe("/admin/types/news?status=drafts&intent=create");
  });

  test("a fragment stays at the end", () => {
    expect(withIntent("/admin/users#top", "create")).toBe("/admin/users?intent=create#top");
  });

  test("an href that already carries an intent gets it replaced, not repeated", () => {
    expect(withIntent("/admin/users?intent=old&x=1", "create")).toBe("/admin/users?intent=create&x=1");
  });

  // The decision the hook carries out. "wait" is the cold-load case: whether the caller may act
  // is not known yet, so the intent is neither delivered on the fail-open default nor lost.
  test("intentStep delivers, drops, or waits", () => {
    expect(intentStep(null, ["create"], true)).toBe("none");
    expect(intentStep("create", ["create"], true)).toBe("deliver");
    expect(intentStep("create", ["create"], false)).toBe("drop");
    expect(intentStep("other", ["create"], true)).toBe("drop");
    expect(intentStep("create", ["create"], "pending")).toBe("wait");
    expect(intentStep("other", ["create"], "pending")).toBe("wait");
  });

  test("only one non-empty value counts as an intent", () => {
    expect(intentFrom({ intent: "create" })).toBe("create");
    expect(intentFrom({})).toBeNull();
    expect(intentFrom({ intent: "" })).toBeNull();
    expect(intentFrom({ intent: ["create", "create"] })).toBeNull();
  });

  // Cleared at delivery, every other parameter kept, so a reload does not repeat the action
  // and the screen's own state (a status tab) survives.
  test("clearing keeps the rest of the query", () => {
    expect(searchWithoutIntent("?intent=create")).toBe("");
    expect(searchWithoutIntent("?status=drafts&intent=create")).toBe("?status=drafts");
    expect(searchWithoutIntent("")).toBe("");
  });
});
