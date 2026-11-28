// The actions the Media screen hands the `mediaFile` slot (docs/decisions/0001, X1), built in
// one pure function so the rule "what a caller may not do is ABSENT, not flagged" and the error
// contract (a `SlotError`, never the editor's banner) can be tested without rendering a screen.

import { ApiError, type Api } from "./api";
import { fallbackFilename } from "./media-format";
import type { MediaFileProps, SlotError } from "./slots";
import type { Media } from "./types";

/** An action handed to a slot: on failure it rejects with a `SlotError` (message, code,
 * status), never an editor-internal error class. The editor does not banner it. */
export function slotAction<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (e) {
      const error: SlotError = e instanceof ApiError ? { message: e.message, code: e.code, status: e.status } : { message: e instanceof Error ? e.message : String(e) };
      throw error;
    }
  };
}

/** Download a media file under the name it was uploaded with.
 *
 * `/media/<key>` serves inline and would save under the opaque storage key, so this mints the
 * signed attachment url instead, through a temporary anchor rather than `location.href`: if the
 * server ever did not send `Content-Disposition: attachment`, assigning location would navigate
 * the editor away from itself. `target="_blank"` is what actually guarantees it never is: a row
 * stored without a filename gets no `content-disposition` at all, and the `download` attribute
 * is ignored cross-origin (the standalone-editor topology `CORS_ORIGINS` exists for). The
 * fallback name keeps such a row saving as something openable. */
export async function downloadMedia(api: Pick<Api, "signMediaDownload" | "resolve">, media: Media): Promise<void> {
  const signed = await api.signMediaDownload(media.id);
  const a = document.createElement("a");
  a.href = api.resolve(signed.url);
  a.rel = "noreferrer";
  a.target = "_blank";
  a.download = media.file.filename ?? fallbackFilename(media);
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export interface MediaFileActionsInput {
  api: Pick<Api, "updateMedia" | "deleteMedia" | "setMediaTerms" | "signMediaDownload" | "resolve">;
  media: Media;
  /** The caller may author (`cms.canEdit`). */
  canEdit: boolean;
  /** The server signs downloads (`cms.mediaDownload`). */
  mediaDownload: boolean;
  /** The server has media terms (`cms.mediaTerms`). */
  mediaTerms: boolean;
  taxa: { id: string; slug: string; label: string }[];
  terms: Record<string, { id: string; label: string }[]>;
  /** This file's term ids. Pass a STABLE function: the default slot reloads when it changes. */
  loadTerms: () => Promise<string[]>;
  /** After a successful alt save, with the saved row. */
  onSaved(media: Media): void;
  /** After a successful move to the trash. */
  onTrashed(id: string): void;
  /** After a successful terms save. */
  onTermsSet(): void;
}

/** The actions for one file, present only where the caller may use them. */
export function mediaFileActions(i: MediaFileActionsInput): Pick<MediaFileProps, "saveAlt" | "trash" | "download" | "tags"> {
  const { api, media } = i;
  return {
    ...(i.canEdit
      ? {
          saveAlt: slotAction(async (alt: string | null) => {
            const saved = await api.updateMedia(media.id, alt);
            i.onSaved(saved);
            return saved;
          }),
          trash: slotAction(async () => {
            await api.deleteMedia(media.id);
            i.onTrashed(media.id);
          }),
        }
      : {}),
    ...(i.mediaDownload ? { download: slotAction(() => downloadMedia(api, media)) } : {}),
    ...(i.mediaTerms
      ? {
          tags: {
            taxa: i.taxa,
            terms: i.terms,
            load: i.loadTerms,
            ...(i.canEdit
              ? {
                  set: slotAction(async (ids: string[]) => {
                    await api.setMediaTerms(media.id, ids);
                    i.onTermsSet();
                  }),
                }
              : {}),
          },
        }
      : {}),
  };
}
