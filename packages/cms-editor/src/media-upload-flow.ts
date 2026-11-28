// The upload a `mediaUpload` slot is handed (docs/decisions/0001, X3): sign, PUT, register,
// retryable per file.
//
// Each `File` keeps how far it got. A retry after the bytes landed reuses the signed ref and only
// registers again (re-signing would upload under a new key and orphan the first object); a
// retry after registration returns the row, and `createMedia` itself answers a repeated
// registration of a blob the caller can see with that row. So a rejection never means "nothing
// was stored", and calling again is always safe:
//
// - Overlapping calls for the same `File` share ONE attempt (a retry pressed while the first is
//   still running, a queue re-firing on a timeout), so they cannot sign twice or race the state.
// - A signed upload url lives for `SIGNED_URL_TTL_MS`. Past that, or when the PUT is refused
//   with 403 (expired token), the bytes may already be in storage (a PUT whose response was
//   lost), so registration is tried with the existing ref first; only if storage does not have
//   them is the file signed again.

import { ApiError, type Api } from "./api";
import type { SlotError } from "./slots";
import type { Media } from "./types";

type SignedUpload = { url: string; ref: { key: string; contentType: string; filename?: string } };

/** How long a signed upload url is used before it is treated as expired: the server signs for
 * 900 s (`signUpload`), less a margin for clock skew and the PUT itself. */
export const SIGNED_URL_TTL_MS = 14 * 60 * 1000;

interface Progress {
  signed?: SignedUpload;
  signedAt?: number;
  put?: boolean;
  row?: Media;
  /** The attempt in flight, shared by overlapping calls. */
  pending?: Promise<Media>;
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

/** `createMedia`'s answer when the bytes are not in storage under the ref. */
const notInStorage = (e: unknown): boolean => e instanceof ApiError && e.status === 400 && /not found in storage/.test(e.message);

/** A retry-safe upload function bound to one API client. Keep ONE per dialog (or screen): the
 * progress of each `File` lives in it. `now` is injectable for tests. */
export function mediaUploader(api: Pick<Api, "call" | "put">, now: () => number = Date.now): (file: File, opts?: UploadOptions) => Promise<Media> {
  const progress = new WeakMap<File, Progress>();

  const attempt = async (file: File, state: Progress, opts: UploadOptions): Promise<Media> => {
    const contentType = file.type || "application/octet-stream";
    const sign = async () => {
      state.signed = await api.call<SignedUpload>("signMediaUpload", { contentType, filename: file.name });
      state.signedAt = now();
      state.put = false;
    };
    const register = async () => {
      state.row = await api.call<Media>("createMedia", { ref: state.signed!.ref, alt: file.name });
      return state.row;
    };

    opts.signal?.throwIfAborted();
    if (!state.signed) await sign();
    // An expired url cannot take the bytes; they may already be there from a PUT whose answer
    // was lost, so try to register first.
    if (!state.put && now() - (state.signedAt ?? 0) > SIGNED_URL_TTL_MS) {
      try {
        return await register();
      } catch (e) {
        if (!notInStorage(e)) throw e;
        await sign();
      }
    }
    if (!state.put) {
      opts.signal?.throwIfAborted();
      try {
        await api.put(state.signed!.url, await file.arrayBuffer(), contentType, opts.signal);
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 403)) throw e;
        // Refused as expired: same rule as above.
        try {
          return await register();
        } catch (inner) {
          if (!notInStorage(inner)) throw inner;
          await sign();
          await api.put(state.signed!.url, await file.arrayBuffer(), contentType, opts.signal);
        }
      }
      state.put = true;
      opts.onProgress?.(file.size, file.size);
    }
    opts.signal?.throwIfAborted();
    return register();
  };

  return async (file, opts = {}) => {
    const state = progress.get(file) ?? {};
    progress.set(file, state);
    if (state.row) return state.row;
    state.pending ??= attempt(file, state, opts).finally(() => { state.pending = undefined; });
    try {
      return await state.pending;
    } catch (e) {
      throw slotError(e);
    }
  };
}
