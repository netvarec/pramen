// `slots.mediaUpload`: confirm, then upload one file after another, as GS's upload dialog.
//
// podoba's `SettingsDialogSurface` (the `edit` geometry GS's settings dialogs use): "Upload
// **files to the library.**", a line saying what happens on confirm, and the chosen files as a
// list, each with its size and its state (waiting, uploading, uploaded, failed). Nothing goes
// out until the user confirms; then the files upload in order through the editor's `upload`,
// which is retry-safe per `File`, so "Retry" just calls it again for the ones that failed. A
// failure keeps the dialog open with the server's message under the file; when every file is
// in, the dialog closes itself and the editor reloads the library.
//
// While an upload runs the dialog cannot be dismissed (Esc, an outside press, the close
// control): leaving would not stop a PUT already under way, only hide it. "Stop" aborts through
// the `signal` instead, and the file it interrupted goes back to waiting.
//
// Opened with no files (the contract allows it: an upload started from a create menu), it shows
// podoba's `FileUpload` drop zone to choose them.

import { Button, CheckIcon, FileUpload, SettingsDialogEmphasis, SettingsDialogSurface } from "@podoba/react";
import { getI18n } from "@pramen/cms-editor/i18n";
import type { MediaUploadProps, SlotError } from "@pramen/cms-editor/slots";
import { useEffect, useRef, useState } from "react";
import { copy } from "./copy";

export type UploadStatus = "waiting" | "uploading" | "done" | "failed";

export interface UploadItem {
  id: number;
  file: File;
  status: UploadStatus;
  /** The server's message, for a failed file. */
  error?: string;
}

let nextId = 0;
const toItem = (file: File): UploadItem => ({ id: nextId++, file, status: "waiting" });

/** The message of whatever `upload` rejected with: a `SlotError` by contract, anything else
 * defensively. */
function messageOf(e: unknown): string {
  const error = e as Partial<SlotError> | null;
  return typeof error?.message === "string" && error.message !== "" ? error.message : copy.t("upload.failedUnknown");
}

/** "84 KB", "2.1 MB", in the editor's language. */
export function formatSize(bytes: number): string {
  const number = new Intl.NumberFormat(getI18n().locale, { maximumFractionDigits: 1 });
  if (bytes < 1024) return `${number.format(bytes)} B`;
  // Compared after rounding, so 1 048 064 bytes reads "1 MB", not "1024 KB".
  const kb = Math.round(bytes / 1024);
  if (kb < 1024) return `${number.format(kb)} KB`;
  return `${number.format(bytes / (1024 * 1024))} MB`;
}

/** The files still to send: everything not uploaded yet, in the order they were chosen. */
export function pendingOf(items: readonly UploadItem[]): UploadItem[] {
  return items.filter((item) => item.status === "waiting" || item.status === "failed");
}

function StatusLabel({ status }: { status: UploadStatus }) {
  if (status === "done") {
    return (
      <span className="flex items-center gap-1 text-fg-muted">
        <CheckIcon aria-hidden="true" className="h-4 w-4" />
        {copy.t("upload.status.done")}
      </span>
    );
  }
  return <span className={status === "failed" ? "text-danger" : "text-fg-muted"}>{copy.t(`upload.status.${status}`)}</span>;
}

/** The chosen files and their state. Exported for tests (the dialog renders in a portal). */
export function UploadList({ items, onRemove }: { items: readonly UploadItem[]; onRemove?: (id: number) => void }) {
  return (
    <ul className="m-0 flex list-none flex-col p-0" data-upload-list="">
      {items.map((item) => (
        <li key={item.id} className="flex flex-col gap-1 border-b border-border py-3 first:pt-0 last:border-b-0">
          <div className="flex min-w-0 items-center justify-between gap-4 text-body">
            <span className="min-w-0 truncate" title={item.file.name}>{item.file.name}</span>
            <span className="flex shrink-0 items-center gap-3 text-small">
              <span className="text-fg-subtle">{formatSize(item.file.size)}</span>
              <StatusLabel status={item.status} />
              {onRemove && item.status !== "done" ? (
                <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-fg-muted" data-upload-remove="" aria-label={copy.t("upload.remove", { name: item.file.name })} onPress={() => onRemove(item.id)}>
                  <span aria-hidden="true">×</span>
                </Button>
              ) : null}
            </span>
          </div>
          {item.status === "failed" && item.error ? <p className="m-0 text-small text-danger">{item.error}</p> : null}
        </li>
      ))}
    </ul>
  );
}

export function MediaUpload({ files, upload, onClose }: MediaUploadProps) {
  const [items, setItems] = useState<UploadItem[]>(() => files.map(toItem));
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ name: string; current: number; total: number } | null>(null);
  const [stopping, setStopping] = useState(false);
  const controller = useRef<AbortController | null>(null);
  // Where focus goes after a row's × removed the focused button: the row now at that index, or
  // (the list emptied) the first control of the body. `null` when nothing was removed.
  const refocus = useRef<number | null>(null);
  const body = useRef<HTMLDivElement>(null);
  // The editor unmounts this on `onClose`; an upload still awaiting must not set state after.
  // Set in the effect, not only by `useRef(true)`: StrictMode's mount, unmount, mount in a
  // development build would otherwise leave it false for good.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
    };
  }, []);
  useEffect(() => {
    const index = refocus.current;
    if (index === null) return;
    refocus.current = null;
    const removes = body.current?.querySelectorAll<HTMLElement>("[data-upload-remove]");
    const next = removes && removes.length > 0 ? removes[Math.min(index, removes.length - 1)] : body.current?.querySelector<HTMLElement>("button");
    next?.focus();
  }, [items]);
  const remove = (id: number) => {
    const index = items.filter((item) => item.status !== "done").findIndex((item) => item.id === id);
    refocus.current = Math.max(index, 0);
    setItems((prev) => prev.filter((item) => item.id !== id));
  };

  const patch = (id: number, next: Partial<UploadItem>) => {
    if (mounted.current) setItems((prev) => prev.map((item) => (item.id === id ? { ...item, ...next } : item)));
  };

  const start = async () => {
    const queue = pendingOf(items);
    if (running || queue.length === 0) return;
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true);
    let failed = 0;
    for (const [index, item] of queue.entries()) {
      if (abort.signal.aborted) break;
      setProgress({ name: item.file.name, current: index + 1, total: queue.length });
      patch(item.id, { status: "uploading", error: undefined });
      try {
        await upload(item.file, { signal: abort.signal });
        patch(item.id, { status: "done" });
      } catch (e) {
        if (abort.signal.aborted) {
          patch(item.id, { status: "waiting" });
          break;
        }
        failed += 1;
        patch(item.id, { status: "failed", error: messageOf(e) });
      }
    }
    if (!mounted.current) return;
    controller.current = null;
    setRunning(false);
    setStopping(false);
    setProgress(null);
    if (failed === 0 && !abort.signal.aborted) onClose();
  };

  const pending = pendingOf(items);
  const failedCount = items.filter((item) => item.status === "failed").length;
  const anyDone = items.some((item) => item.status === "done");
  const primary = failedCount > 0 && failedCount === pending.length ? copy.t("upload.retry") : copy.tp("upload.start", pending.length);

  return (
    <SettingsDialogSurface
      variant="edit"
      isOpen
      isPending={running}
      onOpenChange={(open) => { if (!open) onClose(); }}
      closeLabel={copy.t("upload.close")}
      title={
        <>
          {copy.t("upload.titleLead")} <SettingsDialogEmphasis>{copy.t("upload.titleEm")}</SettingsDialogEmphasis>
        </>
      }
      description={copy.t("upload.description")}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-3">
          {/* Always rendered, only its text changes: a live region mounted together with its
              first text is often not announced. Visually hidden while idle, never `display:
              none`, which takes it out of the accessibility tree. */}
          <p role="status" className={progress ? "m-0 w-full text-small text-fg-muted" : "sr-only"}>
            {progress ? copy.t("upload.progress", { name: progress.name, current: progress.current, total: progress.total }) : ""}
          </p>
          {!running && failedCount > 0 ? <p role="alert" className="m-0 w-full text-small text-danger">{copy.tp("upload.failedSummary", failedCount)}</p> : null}
          {running ? (
            // Pending, not disabled, once pressed: signing and registering cannot be cut by the
            // signal, so the press is acknowledged while that step returns, and focus stays.
            <Button variant="secondary" isPending={stopping} onPress={() => { setStopping(true); controller.current?.abort(); }}>
              {copy.t(stopping ? "upload.stopping" : "upload.stop")}
            </Button>
          ) : (
            <Button variant="secondary" onPress={onClose}>{copy.t(anyDone ? "upload.close" : "upload.cancel")}</Button>
          )}
          {/* Not disabled while running: `isPending` already ignores presses, and a disabled
              button would drop the focus the keyboard user just pressed it with. */}
          <Button isDisabled={!running && pending.length === 0} isPending={running} onPress={() => void start()}>{primary}</Button>
        </div>
      }
    >
      <div ref={body}>
        {items.length === 0 ? (
          <FileUpload allowsMultiple size="large" onFiles={(chosen) => setItems((prev) => [...prev, ...chosen.map(toItem)])} dropLabel={copy.t("upload.drop")} chooseLabel={copy.t("upload.choose")} showFileNames={false} />
        ) : (
          <UploadList items={items} {...(running ? {} : { onRemove: remove })} />
        )}
      </div>
    </SettingsDialogSurface>
  );
}
