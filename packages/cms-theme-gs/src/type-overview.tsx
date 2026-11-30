// `slots.typeOverview`: the first tab under a content type's list, as GS's section summary.
//
// The dashboard's tiles (podoba `DashboardGrid` of `Tile`s), scoped to one content type: a dark
// tile for the whole list and one to start a new entry side by side, then a tile per status tab
// the server can filter by (published, drafts, archived), each opening the list on that tab.
// Without `pagesByStatus` (`statuses` empty) only the first two are drawn, since a status tile
// would land on the whole list.
//
// No numbers, unlike the dashboard: the slot is handed no API and no counts (the contract leaves
// `count` for a later addition), so each tile says what is behind it in words rather than guess.
//
// The new-entry tile is a real link to `createHref`: the list opens New page on arrival, and
// middle-click or "open in new tab" work. The editor hands `createHref` only to a caller who may
// author, so a reviewer-only session gets no tile it would be refused at, and the whole-list tile
// takes the full row. The others call `onStatus`, which is how the editor moves between its own
// tabs.

import { DashboardGrid, DashboardTile, Tile } from "@podoba/react";
import { useI18n } from "@pramen/cms-editor/i18n";
import type { ContentType, PageStatusFilter, TypeOverviewProps } from "@pramen/cms-editor/slots";
import { copy } from "./copy";

/** The new-entry tile's label: the type's declared `labels.newItem`, else the editor's words. */
export function newEntryLabel(contentType: ContentType, t: (key: "createMenu.pageOf", vars: { lower: string }) => string): string {
  // Checked like the editor's own `newItem()`: labels come from the server as JSON.
  const raw: unknown = contentType.labels?.newItem;
  const declared = typeof raw === "string" ? raw.trim() : "";
  return declared ? declared : t("createMenu.pageOf", { lower: contentType.name.toLowerCase() });
}

const STATUS_HINT: Record<PageStatusFilter, "typeOverview.published" | "typeOverview.drafts" | "typeOverview.archived"> = {
  published: "typeOverview.published",
  drafts: "typeOverview.drafts",
  archived: "typeOverview.archived",
};

const WIDE = "h-[240px] w-full min-w-0 md:h-[320px]";

export function TypeOverview({ contentType, statuses, onStatus, createHref }: TypeOverviewProps) {
  const { t } = useI18n();
  return (
    <DashboardGrid>
      <DashboardTile span={createHref ? 6 : 12} className={WIDE}>
        <Tile
          theme="dark"
          eyebrow={contentType.name}
          titleAlign="top"
          subtleTitle
          title={<span className="block w-3/4 pt-4">{copy.t("typeOverview.allTitle")}</span>}
          footer={copy.t("typeOverview.openList")}
          onPress={() => onStatus(null)}
          aria-label={`${contentType.name}: ${copy.t("typeOverview.openList")}`}
        />
      </DashboardTile>
      {createHref ? (
        <DashboardTile span={6} className={WIDE}>
          <Tile
            eyebrow={newEntryLabel(contentType, t)}
            titleAlign="top"
            title={<span className="text-fg-muted">{copy.t("typeOverview.newTitle")}</span>}
            footer={copy.t("typeOverview.create")}
            link={<a href={createHref} />}
          />
        </DashboardTile>
      ) : null}
      {statuses.map((status) => (
        <DashboardTile key={status} span={4} className="h-[200px] w-full min-w-0 md:h-[240px]">
          <Tile
            eyebrow={t(`pages.tab.${status}`)}
            titleAlign="top"
            title={<span className="text-fg-muted">{copy.t(STATUS_HINT[status])}</span>}
            footer={copy.t("typeOverview.open")}
            onPress={() => onStatus(status)}
          />
        </DashboardTile>
      ))}
    </DashboardGrid>
  );
}
