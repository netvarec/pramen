// A SLOT (`slots.createMenu`, contract `CreateMenuProps` in `slots.ts`, docs/decisions/0001,
// X7): a menu of everything the caller can create. The editor has none of its own, so the
// default is `null`, and with it there is no menu and no `openCreateMenu` on any header. A
// theme's module exports a component here; the editor computes the destinations
// (`create-destinations.ts`) and renders it once, in the layout.

import type { ComponentType } from "react";
import type { CreateMenuProps } from "./slots";

export const CreateMenu: ComponentType<CreateMenuProps> | null = null;
