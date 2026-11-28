// One media file's whole detail: the editor's default for `slots.mediaFile` (contract
// `MediaFileProps` in `slots.ts`; docs/decisions/0001, X1).
//
// It composes the `mediaDetail` slot's frame (`MediaDetailFrame`, imported by the specifier
// that slot replaces), so a theme that only rearranges the parts keeps this module and swaps the
// frame. Everything that talks to the server arrives as an action in props; an action the caller
// may not use is absent, so its control is not drawn. Errors stay in the detail: the editor
// does not banner a slot's failed action.

import { Button, Input } from "@podoba/react";
import { useEffect, useState, type ReactNode } from "react";
import { MediaDetailFrame } from "./media-detail";
import { fmtBytes, isImage, mediaExt } from "./media-format";
import { useI18n } from "./i18n";
import { rich } from "./i18n/rich";
import type { MediaFileProps, SlotError } from "./slots";

const messageOf = (e: unknown): string => (e && typeof e === "object" && typeof (e as SlotError).message === "string" ? (e as SlotError).message : String(e));

export function MediaFile({ media, url, tags, saveAlt, trash, download, close }: MediaFileProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const [alt, setAlt] = useState(media.alt ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => setAlt(media.alt ?? ""), [media]);

  /** Run an action, keeping its error here. After `trash` the detail closes and this component
   * unmounts mid-`await`; the `finally` still runs, and a state update on an unmounted
   * component is a no-op. */
  const run = async (action: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setError("");
    try {
      await action();
      after?.();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <MediaDetailFrame
      onClose={close}
      closeLabel={t("common.close")}
      title={rich(t("media.detailTitle", { filename: media.file.filename ?? "" }), { dim: (s) => <span className="text-fg-subtle">{s}</span> })}
      preview={isImage(media) ? (
        <img className="mx-auto mb-3.5 block max-h-[340px] max-w-full rounded-lg bg-surface-muted object-contain" src={url} alt={media.alt ?? ""} />
      ) : (
        <div className="mb-3.5 flex h-[200px] items-center justify-center rounded-lg bg-surface-muted font-mono text-fg-subtle">{mediaExt(media)}</div>
      )}
      details={<>
        <div className="mb-4">
          {saveAlt ? (
            <Input label={t("media.altLabel")} value={alt} onChange={setAlt} placeholder={t("media.altPlaceholder")} />
          ) : (
            // Read-only for a caller who may not author: the text, not a field that 403s.
            <Facts>
              <span>{t("media.altLabel")}</span>
              <span>{media.alt || "–"}</span>
            </Facts>
          )}
        </div>
        <Facts>
          <span>{t("media.type")}</span>
          <span>{media.file.contentType ?? "–"}</span>
          <span>{t("media.size")}</span>
          <span>{fmtBytes(media.file.size)}</span>
          <span>{t("media.uploaded")}</span>
          <span>{media.file.uploadedAt ? i18n.dateTime(media.file.uploadedAt) : (media.createdAt ?? "–")}</span>
          <span>{t("media.url")}</span>
          <span className="break-all">
            <a className="underline underline-offset-2" href={url} target="_blank" rel="noreferrer">/media/{media.file.key}</a>
          </span>
        </Facts>
        {tags && tags.taxa.length > 0 ? <MediaTags tags={tags} /> : null}
        {error ? <Notice role="alert">{error}</Notice> : null}
      </>}
      actions={
        <div className="mt-3.5 flex items-center gap-2">
          {saveAlt ? (
            <Button onPress={() => void run(() => saveAlt(alt || null))} isDisabled={busy || alt === (media.alt ?? "")}>{t("common.save")}</Button>
          ) : null}
          {/* Open at full size in a new tab: the inline render is capped, and for a PDF or a
              video the panel shows only the extension. Nothing is done with the window, so the
              plain `noopener` form is right (it returns null by spec). */}
          <Button variant="secondary" size="sm" onPress={() => window.open(url, "_blank", "noopener")}>{t("media.preview")}</Button>
          {download ? <Button variant="secondary" size="sm" onPress={() => void run(download)} isDisabled={busy}>{t("media.download")}</Button> : null}
          <Button variant="secondary" size="sm" onPress={() => navigator.clipboard?.writeText(url)}>{t("media.copyUrl")}</Button>
          <span className="flex-1" />
          {trash ? (
            // This module is the one that asks: the editor's `trash` never confirms.
            <Button variant="ghost" className="text-danger" isDisabled={busy} onPress={() => { if (confirm(t("media.trashConfirm"))) void run(trash); }}>{t("common.delete")}</Button>
          ) : null}
          <Button variant="ghost" onPress={close}>{t("common.close")}</Button>
        </div>
      }
    />
  );
}

/** Two columns of label and value: the classes of `KV` in `components.tsx`, so the default
 * detail looks exactly as it did before it became a slot. */
function Facts({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-[auto_1fr] gap-x-3.5 gap-y-2 text-[13px] text-fg-muted [&>span:nth-child(odd)]:text-fg-subtle">{children}</div>;
}

/** A message box: the classes of `Banner` in `components.tsx` (green when `ok`). */
function Notice({ ok, role, children }: { ok?: boolean; role: "status" | "alert"; children: ReactNode }) {
  return (
    <div role={role} className={`my-2 rounded-lg border px-3.5 py-2.5 text-small ${ok ? "border-brand-green bg-brand-green/20 text-fg" : "border-danger bg-surface-card text-danger"}`}>{children}</div>
  );
}

/** A file's taxonomy terms. The vocabularies arrive with the props (the library loaded them
 * once for its filter); only this file's assignments are loaded here. Saved as a set: two
 * calls each patching one end of it would race into a state neither asked for. */
function MediaTags({ tags }: { tags: NonNullable<MediaFileProps["tags"]> }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<Set<string> | null>(null);
  // The assignments could not be loaded. Kept apart from "loaded, none ticked": saving from an
  // unknown state would replace the file's terms with whatever is ticked, silently dropping
  // every term it had. So a failed load hides Save and offers a retry.
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState(false);
  const [error, setError] = useState("");
  const { load } = tags;

  useEffect(() => {
    let live = true;
    setSelected(null);
    setLoadFailed(false);
    load()
      .then((ids) => { if (live) setSelected(new Set(ids)); })
      .catch((e) => { if (live) { setLoadFailed(true); setError(messageOf(e)); } });
    return () => { live = false; };
  }, [load, attempt]);

  const toggle = (id: string) => setSelected((prev) => {
    const next = new Set(prev ?? []);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const save = async () => {
    if (!tags.set) return;
    setBusy(true);
    setError("");
    try {
      await tags.set([...(selected ?? [])]);
      setOk(true);
      setTimeout(() => setOk(false), 1200);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  if (loadFailed) {
    return (
      <div className="mt-4 border-t border-border pt-3.5">
        <div className="mb-2 mt-[18px] text-sm text-fg-subtle first:mt-0">{t("media.tags")}</div>
        <Notice role="alert">{error}</Notice>
        <Button size="sm" variant="secondary" onPress={() => { setError(""); setAttempt((n) => n + 1); }}>{t("common.retry")}</Button>
      </div>
    );
  }
  // Until the assignments arrive every box would read unchecked, and a save from that state
  // would silently clear every tag the file has.
  if (selected === null) return <div className="mt-4 border-t border-border pt-3.5 text-small text-fg-subtle">{t("media.loadingTags")}</div>;

  return (
    <div className="mt-4 border-t border-border pt-3.5">
      {/* The classes of `Section` and of the green `Banner` in `components.tsx`: unchanged look. */}
      <div className="mb-2 mt-[18px] text-sm text-fg-subtle first:mt-0">{t("media.tags")}</div>
      {ok ? <Notice ok role="status">{t("media.saved")}</Notice> : null}
      <div className="flex flex-col gap-2.5">
        {tags.taxa.map((tx) => {
          const list = tags.terms[tx.slug] ?? [];
          return (
            <div key={tx.id}>
              <div className="mb-1 text-caption text-fg-subtle">{tx.label}</div>
              {list.length === 0 ? (
                <span className="text-caption text-fg-subtle">{t("media.noTerms")}</span>
              ) : (
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {list.map((term) => (
                    <label key={term.id} className="flex items-center gap-2">
                      {/* Disabled without `set`: no live checkboxes a Save would refuse. */}
                      <input type="checkbox" disabled={!tags.set} checked={selected.has(term.id)} onChange={() => toggle(term.id)} />
                      <span className="text-sm text-fg">{term.label}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {error ? <Notice role="alert">{error}</Notice> : null}
      {tags.set ? <Button size="sm" variant="secondary" className="mt-2.5 self-start" onPress={() => void save()} isDisabled={busy}>{busy ? t("common.saving") : t("media.saveTags")}</Button> : null}
    </div>
  );
}
