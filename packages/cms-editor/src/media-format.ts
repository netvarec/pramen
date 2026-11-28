// How a media row is described on screen: image or not, its extension, a save-as name, a size.
// A LEAF (imports only types and the i18n singleton), shared by the Media screen in
// `components.tsx` and the default `mediaFile` slot (`media-file.tsx`), which must not import
// `components.tsx` back.

import { getI18n } from "./i18n";
import type { Media } from "./types";

/** Whether the browser should render the file as an image. */
export function isImage(m: Media): boolean {
  return (m.file.contentType ?? "").startsWith("image/");
}

/** The extension in capitals ("PDF"), from the filename, else the content type. */
export function mediaExt(m: Media): string {
  const fromType = (m.file.contentType ?? "").split("/")[1];
  const fromName = m.file.filename?.split(".").pop();
  return (fromName ?? fromType ?? "file").slice(0, 5).toUpperCase();
}

/** A save-as name for a row that has no `filename`.
 *
 * Not cosmetic: such rows exist (`createMedia` stores whatever ref it is handed, and the
 * media backfill writes `filename: null` for the ones that had none), and without a name the
 * browser saves the file as `download`, with no extension and nothing to identify it by. The
 * media id keeps it traceable back to the library; the extension comes from the stored
 * content type. */
export function fallbackFilename(m: Media): string {
  const sub = (m.file.contentType ?? "").split("/")[1]?.split("+")[0];
  // Alphanumerics only. An extension needs nothing else, and the content type is
  // caller-supplied: allowing `.` and `-` let `image/../../etc/passwd` through as the
  // "extension" `..`, producing `m-1...`. Anything that is not a plain extension is dropped
  // whole rather than sanitized halfway.
  const safe = sub && /^[a-z0-9]{1,8}$/i.test(sub) ? `.${sub.toLowerCase()}` : "";
  return `${m.id}${safe}`;
}

/** A byte count for people ("84 KB", "1,5 MB"), or "–" when unknown. */
export function fmtBytes(n?: number): string {
  if (!n || n <= 0) return "–";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  // The one decimal in the locale's own separator ("1.5 MB" / "1,5 MB"); whole numbers stay
  // ungrouped, since they are all below 1024.
  const i18n = getI18n();
  const decimal = new Intl.NumberFormat(i18n.tag ?? i18n.locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return `${v < 10 && i > 0 ? decimal.format(v) : Math.round(v)} ${u[i]}`;
}
