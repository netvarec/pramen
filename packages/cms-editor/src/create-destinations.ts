// What the create menu (`slots.createMenu`, docs/decisions/0001, X7) offers, decided HERE so a
// theme does not re-derive roles and capabilities. Each destination is a screen opened with an
// intent that screen acts on (`useIntent`), and only one the caller may use: the rule is the
// one the screen applies when the intent arrives, so the menu never offers a link that lands
// on a screen which then drops it.
//
// - Pages: per content type when the editor splits by type (`/types/:slug`), else the pooled
//   list at `/` when that IS home; only for an author (`canEdit`) once the capability probe
//   has answered, and not at all on a collections-only deployment.
// - Collections: every one listed. `listCollections` is already gated by the collections'
//   editor roles, and the collection screen accepts `create` for any collection it lists.
// - Admin screens: each intent `listAdminPages` returned, already filtered for this caller.
// - Invite: admins, like the Users entry in the nav.
//
// Media (`upload`, `source:<id>`) is not here yet: the Media screen does not act on an intent.
//
// Pure, so it is tested without a router; the layout turns each route into an href and a
// guarded navigation.

import { declaredNewItem } from "./entry-labels";
import { getI18n, type I18n } from "./i18n";
import type { EditorPage } from "./slots";
import type { AdminPageMeta, CollectionMeta, ContentType } from "./types";

export interface CreateRoute {
  id: string;
  kind: "page" | "collection" | "adminPage" | "invite";
  label(): string;
  page: EditorPage;
  params?: Record<string, string>;
  intent: string;
}

export interface CreateRoutesInput {
  /** `null` until the server has answered. */
  contentTypes: ContentType[] | null;
  collections: CollectionMeta[];
  adminPages: AdminPageMeta[];
  isAdmin: boolean;
  /** `cms.canEdit`, meaningful only once `cmsReady`. */
  canEdit: boolean;
  cmsReady: boolean;
  /** A collections-only deployment (`pagesHidden()`). */
  hidePages: boolean;
  /** `splitsByType(...)`: one list per content type rather than the pooled one. */
  splitByType: boolean;
}

export function createRoutes(input: CreateRoutesInput, i18n: () => I18n = getI18n): CreateRoute[] {
  const out: CreateRoute[] = [];
  const t: I18n["t"] = (key, vars) => i18n().t(key, vars);

  if (!input.hidePages && input.cmsReady && input.canEdit && input.contentTypes !== null) {
    if (input.splitByType) {
      for (const type of input.contentTypes) {
        out.push({
          id: `type:${type.slug}`,
          kind: "page",
          label: () => declaredNewItem(type) ?? t("createMenu.pageOf", { name: type.name, lower: type.name.toLowerCase() }),
          page: "type",
          params: { slug: type.slug },
          intent: "create",
        });
      }
    } else {
      // The pooled list is home; on a single-type deployment it speaks that type's words.
      const only = input.contentTypes.length === 1 ? input.contentTypes[0] : undefined;
      out.push({ id: "pages", kind: "page", label: () => declaredNewItem(only) ?? t("createMenu.page"), page: "home", intent: "create" });
    }
  }

  for (const def of input.collections) {
    out.push({
      id: `collection:${def.slug}`,
      kind: "collection",
      label: () => declaredNewItem(def) ?? t("createMenu.collection", { name: def.label, lower: def.label.toLowerCase() }),
      page: "collection",
      params: { slug: def.slug },
      intent: "create",
    });
  }

  for (const screen of input.adminPages) {
    for (const intent of screen.intents ?? []) {
      // The server's label, already in the deployment's language.
      out.push({ id: `app:${screen.slug}:${intent.name}`, kind: "adminPage", label: () => intent.label, page: "admin-page", params: { slug: screen.slug }, intent: intent.name });
    }
  }

  if (input.isAdmin) out.push({ id: "invite", kind: "invite", label: () => t("createMenu.invite"), page: "users", intent: "create" });

  return out;
}
