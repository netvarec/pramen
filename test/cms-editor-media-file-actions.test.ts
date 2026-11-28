// The actions the Media screen hands the `mediaFile` slot (docs/decisions/0001, X1): what a
// caller may not do is ABSENT, and a failed action rejects with a SlotError.

import { describe, expect, test } from "bun:test";
import { ApiError } from "../packages/cms-editor/src/api";
import { mediaFileActions, slotAction } from "../packages/cms-editor/src/media-file-actions";
import type { Media } from "../packages/cms-editor/src/types";

const media: Media = { id: "m-1", file: { key: "main/media/a", filename: "a.png", contentType: "image/png" }, alt: null };

function input(over: Partial<Parameters<typeof mediaFileActions>[0]> = {}) {
  const calls: string[] = [];
  const api = {
    updateMedia: async (_id: string, alt: string | null) => ({ ...media, alt }),
    deleteMedia: async () => ({ ok: true }),
    setMediaTerms: async () => ({ ok: true }),
    signMediaDownload: async () => ({ url: "/files/download?t=x", expiresAt: 0 }),
    resolve: (p: string) => p,
  };
  return {
    calls,
    value: {
      api: api as never,
      media,
      canEdit: true,
      mediaDownload: true,
      mediaTerms: true,
      taxa: [{ id: "t", slug: "topic", label: "Topic" }],
      terms: {},
      loadTerms: async () => [],
      onSaved: () => calls.push("saved"),
      onTrashed: () => calls.push("trashed"),
      onTermsSet: () => calls.push("termsSet"),
      ...over,
    },
  };
}

describe("mediaFileActions", () => {
  test("an author on a full server gets every action", () => {
    const a = mediaFileActions(input().value);
    expect(typeof a.saveAlt).toBe("function");
    expect(typeof a.trash).toBe("function");
    expect(typeof a.download).toBe("function");
    expect(typeof a.tags?.set).toBe("function");
  });

  test("a reviewer-only session gets no saveAlt, no trash and no tags.set", () => {
    const a = mediaFileActions(input({ canEdit: false }).value);
    expect(a.saveAlt).toBeUndefined();
    expect(a.trash).toBeUndefined();
    expect(a.tags).toBeDefined();
    expect(a.tags?.set).toBeUndefined();
  });

  test("no download without cms.mediaDownload, no tags without cms.mediaTerms", () => {
    expect(mediaFileActions(input({ mediaDownload: false }).value).download).toBeUndefined();
    expect(mediaFileActions(input({ mediaTerms: false }).value).tags).toBeUndefined();
  });

  test("success notifies the screen so its list stays in step", async () => {
    const { value, calls } = input();
    const a = mediaFileActions(value);
    expect((await a.saveAlt!("Logo")).alt).toBe("Logo");
    await a.trash!();
    await a.tags!.set!(["x"]);
    expect(calls).toEqual(["saved", "trashed", "termsSet"]);
  });
});

describe("slotAction", () => {
  test("an API error becomes a SlotError with its code and status", async () => {
    const failing = slotAction(async () => { throw new ApiError("refused", "forbidden", 403); });
    await expect(failing()).rejects.toEqual({ message: "refused", code: "forbidden", status: 403 });
  });

  test("anything else becomes a SlotError with its message only", async () => {
    await expect(slotAction(async () => { throw new Error("offline"); })()).rejects.toEqual({ message: "offline" });
    await expect(slotAction(async () => { throw "odd"; })()).rejects.toEqual({ message: "odd" });
  });
});
