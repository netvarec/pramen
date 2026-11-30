// `slots.createMenu`: everything this session can create, as GS's create menu.
//
// podoba's `CreateMenuDialog`: a near full-screen modal with a large centred title ("Let's
// create something new", the middle word in full ink like the CTA pill's) over a scrolling body
// of cards. The editor computes the destinations (roles and capabilities already applied) and
// mounts this once in its layout; the theme only draws them. Grouped as the dashboard's hub is:
// site content (pages and collections) first, then everything else (custom screens, invites,
// uploads, and any kind a later release adds, by its label).
//
// Each card is a real `<a href>`, so middle-click and "open in new tab" work. A plain click goes
// through `go()`, the editor's guarded navigation, which also closes the menu when it went.
//
// The trigger is the CTA pill on every header (`page-header.tsx`, `home.tsx`): GS opens this menu
// with a long press on the pill or Shift+F10, as podoba's `CtaPill onOpenMenu` does. That is an
// accelerator where the header has an action of its own (its tooltip and description say so);
// a header with no action of its own shows a button that opens the menu.

import { CreateMenuDialog, FileTextIcon, FolderIcon, ImageIcon, PencilIcon, PlusIcon, UploadIcon, UserIcon } from "@podoba/react";
import type { CreateDestination, CreateMenuProps } from "@pramen/cms-editor/slots";
import { useId, type MouseEvent, type ReactNode } from "react";
import { copy } from "./copy";

type Group = "content" | "quick";

/** Which of the two groups a destination is listed in. Unknown kinds are quick actions. */
export function createGroup(kind: CreateDestination["kind"]): Group {
  return kind === "page" || kind === "collection" ? "content" : "quick";
}

/** The line under a card's title. */
function hint(kind: CreateDestination["kind"]): string {
  switch (kind) {
    case "page":
    case "collection":
      return copy.t("createMenu.hint.content");
    case "invite":
      return copy.t("createMenu.hint.invite");
    case "upload":
      return copy.t("createMenu.hint.upload");
    case "source":
      return copy.t("createMenu.hint.source");
    default:
      return copy.t("createMenu.hint.screen");
  }
}

function glyph(kind: CreateDestination["kind"]): ReactNode {
  const props = { "aria-hidden": true, className: "h-6 w-6" } as const;
  switch (kind) {
    case "page":
      return <FileTextIcon {...props} />;
    case "collection":
      return <FolderIcon {...props} />;
    case "adminPage":
      return <PencilIcon {...props} />;
    case "invite":
      return <UserIcon {...props} />;
    case "upload":
      return <UploadIcon {...props} />;
    case "source":
      return <ImageIcon {...props} />;
    default:
      return <PlusIcon {...props} />;
  }
}

/** A plain primary click: anything else (a modifier, the middle button) is the browser's. */
function plainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

const CARD =
  "flex h-full min-h-[136px] flex-col items-center justify-center gap-2 rounded-lg bg-surface-card p-5 text-center text-fg no-underline outline-none transition-[background-color,box-shadow] duration-200 hover:bg-surface-muted hover:shadow-[0_2px_8px_rgb(0_0_0/0.06)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

function Card({ destination }: { destination: CreateDestination }) {
  return (
    <li className="col-span-2 md:col-span-4 xl:col-span-3">
      <a
        href={destination.href}
        className={CARD}
        onClick={(event) => {
          if (!plainClick(event)) return;
          event.preventDefault();
          destination.go();
        }}
      >
        <span className="flex h-6 w-6 items-center justify-center text-fg">{glyph(destination.kind)}</span>
        <span className="text-heading5 font-medium">{destination.label()}</span>
        <span className="text-small text-fg-muted">{hint(destination.kind)}</span>
      </a>
    </li>
  );
}

/** The menu's body: the groups and their cards. Exported for tests (the dialog renders in a
 * portal). */
export function CreateMenuBody({ destinations }: Pick<CreateMenuProps, "destinations">) {
  const groups = (["content", "quick"] as const)
    .map((id) => ({ id, title: copy.t(`createMenu.group.${id}`), items: destinations.filter((d) => createGroup(d.kind) === id) }))
    .filter((group) => group.items.length > 0);
  return groups.map((group) => <Group key={group.id} title={group.title} items={group.items} />);
}

/** One group, a region named by its own heading. */
function Group({ title, items }: { title: string; items: CreateDestination[] }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="mb-8">
      <h3 id={id} className="mb-4 text-heading5 font-medium text-fg">{title}</h3>
      <ul className="m-0 grid list-none grid-cols-4 gap-2 p-0 md:grid-cols-12 md:gap-4">
        {items.map((destination) => <Card key={destination.id} destination={destination} />)}
      </ul>
    </section>
  );
}

export function CreateMenu({ destinations, isOpen, onOpenChange }: CreateMenuProps) {
  return (
    <CreateMenuDialog
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      closeLabel={copy.t("createMenu.close")}
      title={
        <>
          <span className="text-fg-muted">{copy.t("createMenu.titleLead")} </span>
          <span className="text-fg">{copy.t("createMenu.titleEm")}</span>
          <span className="text-fg-muted"> {copy.t("createMenu.titleTail")}</span>
        </>
      }
    >
      <CreateMenuBody destinations={destinations} />
    </CreateMenuDialog>
  );
}
