// The upload a `mediaUpload` slot is handed (docs/decisions/0001, X3) is retry-safe per file:
// a retry after a failed PUT does not sign again (which would orphan the first object under a
// new key), a retry after success returns the same row, and failures reach the slot as a
// SlotError.

import { describe, expect, test } from "bun:test";
import { ApiError } from "../packages/cms-editor/src/api";
import { mediaUploader } from "../packages/cms-editor/src/media-upload-flow";

function fakeApi(opts: { failPuts?: number } = {}) {
  const log: string[] = [];
  let putsToFail = opts.failPuts ?? 0;
  let signs = 0;
  return {
    log,
    api: {
      call: async (name: string) => {
        log.push(name);
        if (name === "signMediaUpload") {
          signs++;
          return { url: `/files/upload/${signs}`, ref: { key: `main/media/${signs}`, contentType: "image/png" } } as never;
        }
        return { id: "m-1", file: { key: "main/media/1" } } as never;
      },
      put: async (url: string) => {
        log.push(`put ${url}`);
        if (putsToFail > 0) {
          putsToFail--;
          throw new ApiError("upload failed (503)", "upload_failed", 503);
        }
      },
    },
  };
}

const file = () => new File([new Uint8Array([1, 2, 3])], "logo.png", { type: "image/png" });

describe("mediaUploader", () => {
  test("sign, put, register", async () => {
    const { api, log } = fakeApi();
    const row = await mediaUploader(api as never)(file());
    expect(row.id).toBe("m-1");
    expect(log).toEqual(["signMediaUpload", "put /files/upload/1", "createMedia"]);
  });

  test("a failed PUT rejects with a SlotError, and the retry reuses the signed ref", async () => {
    const { api, log } = fakeApi({ failPuts: 1 });
    const upload = mediaUploader(api as never);
    const f = file();
    await expect(upload(f)).rejects.toEqual({ message: "upload failed (503)", code: "upload_failed", status: 503 });
    await upload(f);
    expect(log).toEqual(["signMediaUpload", "put /files/upload/1", "put /files/upload/1", "createMedia"]);
  });

  test("a file that already uploaded returns its row without another request", async () => {
    const { api, log } = fakeApi();
    const upload = mediaUploader(api as never);
    const f = file();
    const first = await upload(f);
    const again = await upload(f);
    expect(again).toBe(first);
    expect(log.filter((x) => x === "createMedia")).toHaveLength(1);
  });

  test("overlapping calls for the same file share one attempt", async () => {
    const { api, log } = fakeApi();
    const upload = mediaUploader(api as never);
    const f = file();
    const [a, b] = await Promise.all([upload(f), upload(f)]);
    expect(a).toBe(b);
    expect(log.filter((x) => x === "signMediaUpload")).toHaveLength(1);
    expect(log.filter((x) => x === "createMedia")).toHaveLength(1);
  });

  // The signed url expires; the bytes may still have landed (a PUT whose answer was lost).
  test("after the url expired, the bytes that landed are registered without signing again", async () => {
    const { api, log } = fakeApi({ failPuts: 1 });
    let clock = 0;
    const upload = mediaUploader(api as never, () => clock);
    const f = file();
    await expect(upload(f)).rejects.toBeDefined();
    clock = 15 * 60 * 1000;
    await upload(f);
    expect(log).toEqual(["signMediaUpload", "put /files/upload/1", "createMedia"]);
  });

  test("after the url expired with nothing in storage, the file is signed again", async () => {
    const { api, log } = fakeApi({ failPuts: 1 });
    const original = api.call;
    let refusedOnce = false;
    api.call = async (name: string) => {
      if (name === "createMedia" && !refusedOnce) {
        refusedOnce = true;
        log.push(name);
        throw new ApiError("uploaded file not found in storage", "bad_request", 400);
      }
      return original(name);
    };
    let clock = 0;
    const upload = mediaUploader(api as never, () => clock);
    const f = file();
    await expect(upload(f)).rejects.toBeDefined();
    clock = 15 * 60 * 1000;
    await upload(f);
    expect(log).toEqual(["signMediaUpload", "put /files/upload/1", "createMedia", "signMediaUpload", "put /files/upload/2", "createMedia"]);
  });

  test("progress is reported once the bytes are out", async () => {
    const { api } = fakeApi();
    const seen: [number, number][] = [];
    await mediaUploader(api as never)(file(), { onProgress: (sent, total) => seen.push([sent, total]) });
    expect(seen).toEqual([[3, 3]]);
  });
});
