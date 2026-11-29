// A SLOT (`slots.mediaOverview`, contract `MediaOverviewSlot` in `slots.ts`, docs/decisions/0001,
// X2): the Media screen's content before a kind is chosen. The editor has none of its own, so
// the default is `null` and the screen opens on the grid, as it always did.

import type { MediaOverviewSlot } from "./slots";

export const mediaOverview: MediaOverviewSlot | null = null;
