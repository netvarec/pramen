// A SLOT (`slots.typeOverview`, contract `TypeOverviewProps` in `slots.ts`, docs/decisions/0001,
// X5): the first tab under a content type's page list. The editor has none of its own, so the
// default is `null` and the list opens as it always did.

import type { ComponentType } from "react";
import type { TypeOverviewProps } from "./slots";

export const TypeOverview: ComponentType<TypeOverviewProps> | null = null;
