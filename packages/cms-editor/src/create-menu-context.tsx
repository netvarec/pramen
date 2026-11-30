// How a header learns that there is a create menu to open (docs/decisions/0001, X7). The
// layout renders the menu (`slots.createMenu`) and provides its opener here; with no menu it
// provides `undefined`, so `openCreateMenu` is ABSENT from the headers rather than a function
// that does nothing.

import { createContext, useContext, type ComponentType } from "react";
import type { PageHeaderProps } from "./slots";

export const OpenCreateMenuContext = createContext<(() => void) | undefined>(undefined);

/** The opener, or `undefined` when the deployment has no create menu. */
export function useOpenCreateMenu(): (() => void) | undefined {
  return useContext(OpenCreateMenuContext);
}

/** A screen header (`slots.pageHeader`) handed `openCreateMenu` from the layout, so the call
 * sites stay as they are. A value a call site passes itself wins. */
export function withCreateMenu(Header: ComponentType<PageHeaderProps>): ComponentType<PageHeaderProps> {
  return function HeaderWithCreateMenu(props: PageHeaderProps) {
    const open = useOpenCreateMenu();
    return <Header {...props} {...(open && !props.openCreateMenu ? { openCreateMenu: open } : {})} />;
  };
}
