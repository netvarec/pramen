// `slots.pageHeader`: a list screen's header as the Graphic Standard draws it.
//
// GS's `BrandPageHeader`: the screen's name in muted grey over its state ("Media / 3 files"),
// 30/32px medium, and on the right a mint `CtaPill` carrying the screen's real primary action.
// The pill's sentence ("Let's create something new") is GS's voice; the button inside it is the
// EDITOR's, passed in as `children` with its own handler, ref, label and disabled state, so the
// theme restyles the action without re-implementing it. An earlier stylesheet-only attempt
// rewrote the action's label with pseudo-elements and ended up saying "New template" over an
// upload; owning the component is what ends that.
//
// Media is the one screen whose action is not one button. The editor hands it a hidden
// `<input type="file">` and the button that clicks it, and GS puts uploads behind the pill's
// create hub (the pill expands into a panel explaining what will happen). Detected by that
// input rather than by the screen's name: the name is translated and a deployment may rename
// it, the input is what makes it an upload.
//
// Not sticky, unlike the editor's own header: GS's header scrolls with the page.
//
// The pill is also the create menu's trigger (`slots.createMenu`, see `create-menu.tsx`), as in
// GS: a long press on it, or Shift+F10 on its action, opens the menu. That is an ACCELERATOR on
// a screen with an action of its own: every destination is also reachable through the nav and
// the screen's own button. The action says so (`useCreateMenuTrigger`): a tooltip for a mouse,
// and a description for a screen reader. A screen with no action of its
// own (a reviewer's list) gets one visible button in the pill that opens the menu. All of it only
// when the editor hands `openCreateMenu`, which it does only when there is a menu and something
// in it.
//
// The hint is the theme's, not `CtaPill`'s `menuHint`: podoba hands that (and its hold ring) to
// the action through a context only its `CtaPillAction` reads, and the actions here are the
// editor's own `Button`s, which cannot become one. So no hold ring either, until podoba exports
// what `CtaPillAction` reads.

import { BrandPageHeader, Button, CtaPill, type CtaPillProps } from "@podoba/react";
import { useI18n } from "@pramen/cms-editor/i18n";
import type { PageHeaderProps } from "@pramen/cms-editor/slots";
import { Children, cloneElement, createContext, isValidElement, useContext, useId, type ReactElement, type ReactNode } from "react";
import { copy } from "./copy";

/** GS `CtaPillAction`: a 40px hit target, 12px horizontal padding, 13/16 regular type, dark
 * ink on the mint pill. Put on the editor's own `Button`s, and on the dashboard's. */
export const HERO_ACTION =
  "h-10 bg-surface-inverted px-3 font-normal leading-4 tracking-[0] text-fg-inverted hover:bg-surface-inverted/90 data-[pressed]:bg-surface-inverted";

/** The screen's column: the editor's own gutter and width, so the header lines up with the list
 * under it on every deployment that re-proportions the editor (see `app.css`). */
const COLUMN = "gs-page-header mx-auto w-full max-w-[var(--pramen-content-max)] px-[var(--pramen-gutter)]";

/**
 * Whether a header may dock its CTA to the bottom of a phone's screen (podoba's default).
 *
 * One docked CTA per screen: the dashboard renders the editor's pooled page list under its own
 * header on a one-content-type deployment, and two fixed docks would sit on top of each other.
 * The dashboard turns docking off for the list it hosts; everywhere else it stays on.
 */
export const PageHeaderDock = createContext(true);

/** The props a pill action carries when it also opens the create menu. */
export interface CreateMenuActionProps {
  "aria-describedby"?: string;
}

/**
 * The create menu's trigger on a CTA pill, shared with the dashboard: the `CtaPill` props that
 * open the menu on a long press or Shift+F10, the description for the pill's action (by id), the
 * visually hidden description itself (render it anywhere in the header), and `actions`, which
 * puts the same words on the actions as a tooltip. All inert when there is no menu.
 *
 * The tooltip is on a wrapper, and there is no `aria-keyshortcuts`: react-aria's `Button` drops
 * both props before the DOM (only `aria-describedby` of the three reaches it), and the
 * description already names the shortcut.
 */
export function useCreateMenuTrigger(openCreateMenu: (() => void) | undefined): {
  pill: Pick<CtaPillProps, "onOpenMenu">;
  action: CreateMenuActionProps;
  hint: ReactNode;
  actions: (node: ReactNode) => ReactNode;
} {
  const id = useId();
  if (!openCreateMenu) return { pill: {}, action: {}, hint: null, actions: (node) => node };
  const text = copy.t("createMenu.pillHint");
  return {
    pill: { onOpenMenu: openCreateMenu },
    action: { "aria-describedby": id },
    hint: <span id={id} className="sr-only">{text}</span>,
    actions: (node) => <span className="inline-flex gap-2" title={text}>{node}</span>,
  };
}

function isFileInput(node: ReactNode): boolean {
  return isValidElement<{ type?: string }>(node) && node.type === "input" && node.props.type === "file";
}

/** The editor's podoba `Button`s get the pill's action style (and the create menu's hint, when
 * there is one); anything else (the file input) is passed through untouched, and every child is
 * rendered. */
function asPillActions(children: ReactNode, extra: CreateMenuActionProps = {}): ReactNode {
  return Children.map(children, (child) =>
    isValidElement<{ className?: string }>(child) && child.type === Button
      ? cloneElement(child as ReactElement<{ className?: string } & CreateMenuActionProps>, { ...extra, className: `${child.props.className ?? ""} ${HERO_ACTION}` })
      : child,
  );
}

function Greeting({ lead, em }: { lead: string; em: string }) {
  return (
    <>
      <span className="text-fg-muted">{lead}</span>
      <br />
      {em}
    </>
  );
}

export function PageHeader({ lead, em, children, openCreateMenu }: PageHeaderProps) {
  const { t } = useI18n();
  const docked = useContext(PageHeaderDock);
  const items = Children.toArray(children);
  const inputs = items.filter(isFileInput);
  const menu = useCreateMenuTrigger(openCreateMenu);

  if (inputs.length > 0) {
    const actions = asPillActions(items.filter((child) => !isFileInput(child)));
    return (
      <div className={`${COLUMN} pb-6`}>
        {/* Outside the header, and always mounted: the upload button inside the hub holds a ref
            to this input, and the hub unmounts its content when it closes. */}
        {inputs}
        {menu.hint}
        <BrandPageHeader
          className="mb-0"
          mobileCtaDocked={docked}
          greeting={<Greeting lead={lead} em={em} />}
          ctaLabel={copy.t("media.hubOpen")}
          closeLabel={copy.t("media.hubClose")}
          cta={({ expanded, controls, toggle }) => (
            <CtaPill lead={copy.t("cta.media.lead")} emphasis={copy.t("cta.media.emphasis")} tail={copy.t("cta.media.tail")} {...menu.pill}>
              {menu.actions(
                <Button className={HERO_ACTION} onPress={toggle} aria-expanded={expanded} aria-controls={controls} {...menu.action}>
                  {copy.t("media.hubOpen")}
                </Button>,
              )}
            </CtaPill>
          )}
          createHub={
            <div className="flex flex-col gap-3 p-5 pr-14 text-fg-on-brand">
              <h2 className="text-heading4">{copy.t("media.hubTitle")}</h2>
              <p className="text-small">{copy.t("media.hubBody")}</p>
              <div className="flex flex-wrap gap-2">{actions}</div>
            </div>
          }
        />
      </div>
    );
  }

  // The sentence on the pill follows the screen. Users is compared by the editor's own word for
  // it, which is exactly what the editor passes as `lead` there; anything else gets the generic
  // "create something new", which is true of every other list with an action.
  const users = lead === t("users.lead");
  const pill = users
    ? { lead: copy.t("cta.users.lead"), emphasis: copy.t("cta.users.emphasis"), tail: copy.t("cta.users.tail") }
    : { lead: copy.t("cta.lead"), emphasis: copy.t("cta.emphasis"), tail: copy.t("cta.tail") };
  return (
    <div className={`${COLUMN} pb-6`}>
      {items.length > 0 ? menu.hint : null}
      <BrandPageHeader
        className="mb-0"
        mobileCtaDocked={docked}
        greeting={<Greeting lead={lead} em={em} />}
        cta={
          items.length > 0 ? (
            <CtaPill {...pill} {...menu.pill}>
              {menu.actions(asPillActions(children, menu.action))}
            </CtaPill>
          ) : openCreateMenu ? (
            <CtaPill {...pill}>
              <Button className={HERO_ACTION} onPress={openCreateMenu} aria-haspopup="dialog">
                {copy.t("createMenu.open")}
              </Button>
            </CtaPill>
          ) : undefined
        }
      />
    </div>
  );
}
