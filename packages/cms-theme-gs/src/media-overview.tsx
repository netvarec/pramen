// `slots.mediaOverview`: the Media screen's first view, as GS's library summary.
//
// GS Library's six tiles in two columns (podoba's `DashboardGrid`, each tile half the width on a
// desktop and stacked on a phone): a dark summary tile with the library's size that opens "All",
// one `LibrarySummaryCard` per kind showing its newest file (a cover for an image or a video, an
// inset SVG, a line for a document or an audio file) that opens that kind's grid, and "Recently
// added" with the newest file of all, which opens its detail. podoba's card does the previews; the
// theme only decides what goes in each.
//
// Counts come from the server (`count`, present only when it declares `counts`). Without them
// the overview says no number: the summary speaks of the library in words, and a kind's footer
// says only whether there is more than the file shown (it asks `recent` for two). A number taken
// from a capped list is the thing the contract exists to prevent.
//
// Everything refetches when `revision` moves (an upload, a trash, a saved alt text...). Each tile
// loads on its own, and a tile that fails offers its own retry, so one failed read costs one tile.
//
// `other` has no tile, as in GS: it is the kind nothing else claimed, reachable from the tabs.

import { Button, DashboardGrid, DashboardTile, LibrarySummaryCard, Tile, type LibrarySummaryFile } from "@podoba/react";
import { getI18n, useI18n } from "@pramen/cms-editor/i18n";
import type { Media, MediaKind, MediaOverviewProps, MediaOverviewSlot } from "@pramen/cms-editor/slots";
import { useEffect, useState, type ReactNode } from "react";
import { copy } from "./copy";

/** The kinds that get a tile, in GS's order. */
export const OVERVIEW_KINDS = ["image", "video", "audio", "document"] as const satisfies readonly MediaKind[];

type Read<T> = { phase: "loading" } | { phase: "failed" } | { phase: "ready"; value: T };

/** Load once per `revision` (and per retry), dropping an answer that arrives after the next. */
function useRead<T>(load: () => Promise<T>, revision: number): [Read<T>, () => void] {
  const [state, setState] = useState<Read<T>>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ phase: "loading" });
    load().then(
      (value) => { if (live) setState({ phase: "ready", value }); },
      () => { if (live) setState({ phase: "failed" }); },
    );
    return () => { live = false; };
    // `load` closes over props that stay the same functions between bumps (the contract), so
    // `revision` and the retry counter are what a refetch follows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision, attempt]);
  return [state, () => setAttempt((n) => n + 1)];
}

/** What podoba's card needs to know about a file. */
export function summaryFile(media: Media, url: (media: Media) => string): LibrarySummaryFile {
  const filename = media.file.filename ?? undefined;
  return {
    name: media.alt?.trim() || filename || media.id,
    src: url(media),
    ...(media.file.contentType ? { contentType: media.file.contentType } : {}),
    ...(filename ? { filename } : {}),
  };
}

/** A kind tile's footer: an exact count of the others when the server counts, else only whether
 * there is more than the file shown. */
export function kindFooter(shown: number, more: boolean, total: number | null): string {
  if (shown === 0) return "";
  if (total !== null) return total <= 1 ? copy.t("overview.noOtherFiles") : copy.tp("overview.otherFiles", total - 1);
  return more ? copy.t("overview.moreFiles") : copy.t("overview.noOtherFiles");
}

/** The summary tile's sentence. `null` total: the server does not count, so no number. */
export function summaryTitle(total: number | null): ReactNode {
  if (total === null) return copy.t("overview.summaryUncounted");
  if (total === 0) {
    return (
      <>
        {copy.t("overview.emptyLead")} <span className="text-fg-inverted">{copy.t("overview.emptyEm")}</span>
        {copy.t("overview.emptyTail")}
      </>
    );
  }
  return (
    <>
      {copy.tp("overview.countLead", total)} <span className="text-fg-inverted">{getI18n().number(total)}</span>{" "}
      {copy.tp("overview.countNoun", total)}
      {copy.t("overview.countTail")}
    </>
  );
}

const CELL = "h-[280px] w-full min-w-0 md:h-[380px]";

function Pending({ title, failed, retry }: { title: string; failed: boolean; retry: () => void }) {
  return (
    <Tile
      eyebrow={title}
      titleAlign="top"
      title={<span className="text-fg-muted">{copy.t(failed ? "overview.failed" : "overview.loading")}</span>}
      footer={failed ? <Button variant="secondary" size="sm" onPress={retry}>{copy.t("overview.retry")}</Button> : undefined}
    />
  );
}

function SummaryTile({ count, onKind, revision }: Pick<MediaOverviewProps, "count" | "onKind" | "revision">) {
  const [total, retry] = useRead(() => (count ? count(null) : Promise.resolve(null)), revision);
  const label = copy.t("overview.summary");
  if (total.phase !== "ready") return <Pending title={label} failed={total.phase === "failed"} retry={retry} />;
  return (
    <Tile
      theme="dark"
      eyebrow={label}
      titleAlign="top"
      subtleTitle
      title={<span className="block w-3/4 pt-4">{summaryTitle(total.value)}</span>}
      footer={copy.t("overview.explore")}
      onPress={() => onKind(null)}
      pressLabel={copy.t("overview.explore")}
    />
  );
}

function KindTile({ kind, recent, count, url, onKind, revision }: Omit<MediaOverviewProps, "onOpen"> & { kind: (typeof OVERVIEW_KINDS)[number] }) {
  const { t } = useI18n();
  const [read, retry] = useRead(async () => {
    const [rows, total] = await Promise.all([recent(kind, 2), count ? count(kind) : Promise.resolve(null)]);
    return { rows, total };
  }, revision);
  const title = t(`media.kind.${kind}`);
  if (read.phase !== "ready") return <Pending title={title} failed={read.phase === "failed"} retry={retry} />;
  const latest = read.value.rows[0];
  const file = latest ? summaryFile(latest, url) : undefined;
  return (
    <LibrarySummaryCard
      title={title}
      {...(file ? { file } : {})}
      emptyTitle={<span className="text-fg-muted">{copy.t("overview.emptyKind")}</span>}
      {...(file && (kind === "document" || kind === "audio")
        ? { fileTitle: <span className="text-fg-muted">{copy.t(kind === "audio" ? "overview.latestAudio" : "overview.latestDocument")} <span className="text-fg">{file.name}</span>.</span> }
        : {})}
      footer={kindFooter(read.value.rows.length, read.value.rows.length > 1, read.value.total) || undefined}
      previewUnavailableLabel={copy.t("overview.previewUnavailable")}
      unknownTypeLabel={copy.t("overview.unknownType")}
      onPress={() => onKind(kind)}
    />
  );
}

function RecentTile({ recent, url, onOpen, revision }: Pick<MediaOverviewProps, "recent" | "url" | "onOpen" | "revision">) {
  const [read, retry] = useRead(() => recent(null, 1), revision);
  const title = copy.t("overview.recent");
  if (read.phase !== "ready") return <Pending title={title} failed={read.phase === "failed"} retry={retry} />;
  const latest = read.value[0];
  if (!latest) return <LibrarySummaryCard title={title} emptyTitle={<span className="text-fg-muted">{copy.t("overview.emptyRecent")}</span>} />;
  const at = latest.file.uploadedAt ?? (latest.createdAt ? Date.parse(latest.createdAt) : NaN);
  return (
    <LibrarySummaryCard
      title={title}
      documentLayout="centered"
      file={summaryFile(latest, url)}
      {...(Number.isFinite(at) ? { footer: copy.t("overview.added", { date: new Intl.DateTimeFormat(getI18n().locale, { dateStyle: "medium" }).format(at) }) } : {})}
      previewUnavailableLabel={copy.t("overview.previewUnavailable")}
      unknownTypeLabel={copy.t("overview.unknownType")}
      onPress={() => onOpen(latest.id)}
    />
  );
}

export function MediaOverview(props: MediaOverviewProps) {
  return (
    <DashboardGrid>
      <DashboardTile span={6} className={CELL}>
        <SummaryTile count={props.count} onKind={props.onKind} revision={props.revision} />
      </DashboardTile>
      {OVERVIEW_KINDS.map((kind) => (
        <DashboardTile key={kind} span={6} className={CELL}>
          <KindTile kind={kind} recent={props.recent} count={props.count} url={props.url} onKind={props.onKind} revision={props.revision} />
        </DashboardTile>
      ))}
      <DashboardTile span={6} className={CELL}>
        <RecentTile recent={props.recent} url={props.url} onOpen={props.onOpen} revision={props.revision} />
      </DashboardTile>
    </DashboardGrid>
  );
}

export const mediaOverview: MediaOverviewSlot = {
  label: () => copy.t("overview.label"),
  Component: MediaOverview,
};
