// The module `slots.mediaUpload` replaces (contract `MediaUploadProps` in `slots.ts`;
// docs/decisions/0001, X3). The editor's default is NO component: files upload as soon as they
// are chosen, as they always have. A theme exports its own `MediaUpload` (a confirmation, a
// queue with retry) and the editor mounts it instead.

import type { ComponentType } from "react";
import type { MediaUploadProps } from "./slots";

export const MediaUpload: ComponentType<MediaUploadProps> | null = null;
