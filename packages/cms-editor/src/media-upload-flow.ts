// The upload a `mediaUpload` slot is handed (docs/decisions/0001, X3): sign, PUT, register,
// retryable per file.
//
// Each `File` keeps how far it got. A retry after the bytes landed reuses the signed ref and only
// registers again (re-signing would upload under a new key and orphan the first object); a
// retry after registration returns the row, and `createMedia` itself answers a repeated
// registration of a blob the caller can see with that row. So a rejection never means "nothing
// was stored", and calling again is always safe.

import { ApiError, type Api } from "./api";
import type { SlotError } from "./slots";
import type { Media } from "./types";

type SignedUpload = { url: string; ref: { key: string; contentType: string; filename?: string } };

interface Progress {
  signed?: SignedUpload;
  put?: boolean;
  row?: Media;
}

export interface UploadOptions {
  /** Abort between steps and during the PUT. An aborted upload can be retried. */
  signal?: AbortSignal;
  /** Called as the bytes go out. The PUT is one request, so today it reports once, at the end. */
  onProgress?(sent: number, total: number): void;
}

/** The slot's error shape, from whatever the API client threw. */
function slotError(e: unknown): SlotError {
  if (e instanceof ApiError) return { message: e.message, code: e.code, status: e.status };
  if (e && typeof e === "object" && "name" in e && (e as { name: unknown }).name === "AbortError") return { message: "aborted", code: "aborted" };
  return { message: e instanceof Error ? e.message : String(e) };
}

/** A retry-safe upload function bound to one API client. Keep ONE per dialog (or screen): the
 * progress of each `File` lives in it. */
export function mediaUploader(api: Pick<Api, "call" | "put">): (file: File, opts?: UploadOptions) => Promise<Media> {
  const progress = new WeakMap<File, Progress>();
  return async (file, opts = {}) => {
    const state = progress.get(file) ?? {};
    progress.set(file, state);
    if (state.row) return state.row;
    const contentType = file.type || "application/octet-stream";
    try {
      opts.signal?.throwIfAborted();
      state.signed ??= await api.call<SignedUpload>("signMediaUpload", { contentType, filename: file.name });
      if (!state.put) {
        opts.signal?.throwIfAborted();
        await api.put(state.signed.url, await file.arrayBuffer(), contentType, opts.signal);
        state.put = true;
        opts.onProgress?.(file.size, file.size);
      }
      opts.signal?.throwIfAborted();
      state.row = await api.call<Media>("createMedia", { ref: state.signed.ref, alt: file.name });
      return state.row;
    } catch (e) {
      throw slotError(e);
    }
  };
}
