// App-wide context for the routed editor: the HTTP client, the persisted config, the
// signed-in identity (`me`), and a global error sink rendered by the root layout. Also
// owns the pre-route config gate: when there's no base URL + token yet, it renders the
// Setup screen instead of mounting the router at all.

import { Button, Input } from "@podoba/react";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Api, clearConfig, isTokenExpired, loadConfig, saveConfig, type Config } from "./api";
import { BRAND, SETUP_TITLE, type BrandConfig } from "./brand";
import { getI18n, useI18n } from "./i18n";
import { rich } from "./i18n/rich";
import { CenteredCard } from "./centered-card";
import { readBackend, type BackendHost } from "./mount";
import type { AccountProfile } from "./slots";
import { DEFAULT_CAPABILITIES, type AdminPageMeta, type CmsCapabilities, type CollectionMeta, type ContentType, type JsonValue } from "./types";

declare global {
  interface Window {
    /** Runtime config written by the SHELL that served the editor: a server-rendered
     * inline script, not a file anyone hand-edits (see `PramenAdmin.astro` in
     * @pramen/cms-astro, and the dev preview in scripts/build.ts). */
    PRAMEN_CMS_EDITOR?: {
      /** Which CMS Worker to call, and as which tenant. Declared by the shell because the
       * server already knows, and it is what makes the Setup screen a token field and
       * nothing else. `url: ""` means the CMS is on this same origin. */
      backend?: { url?: string; tenant?: string };
      signInUrl?: string;
      /** Where SIGNING OUT goes, instead of `signInUrl`: a page that ends the identity
       * provider's session too. Unset = signing out goes to `signInUrl` as before. */
      signOutUrl?: string;
      /** Hide the Pages tab for deployments that use collections only, with no block/page
       * building. The tab is otherwise always shown and lands on an empty list, which
       * reads as "the CMS is broken" rather than "this site has no pages". */
      hidePages?: boolean;
      /** Which chrome the nav wears: `"sidebar"` (the default rail) or `"topbar"` (the
       * Graphic Standard bar: brand left, tabs right, avatar at the end).
       *
       * A deployment-level choice, not a reading preference like the theme or a folded nav
       * group: it is the shape of the product this admin is part of, and it decides the
       * chrome's height, which every sticky offset below it is measured against. See
       * `ChromeLayout` in `chrome.ts`. */
      layout?: "sidebar" | "topbar";
      /** Extra top-nav links to companion tools the host serves (e.g. a curation page).
       * Rendered as plain external `<a>` links, positioned by `order` (see `NAV_ORDER`) and
       * defaulting to after the built-in tabs. */
      extraNav?: { label: string; href: string; target?: "_blank" | "_self"; order?: number }[];
      /** Module URLs of this deployment's PANEL bundles: the project's own React screens,
       * rendered inside the chrome at `/apps/:slug`. Imported by the editor at boot (see
       * `main.tsx`), not by a script tag of the shell's, because the shared React they
       * import has to be published first. */
      panels?: string[];
      /** The wordmark in the topbar, on the Setup screen, and in the browser tab.
       *
       * This editor ships as a package an agency deploys FOR ITS CLIENT, so the default
       * put the framework's name where the client's belongs: someone logging into their
       * own CMS was greeted by "pramen". Set `name` (and optionally `suffix`) to the
       * deployment's own; `suffix: null` drops the "· cms" half entirely. */
      brand?: BrandConfig;
      /** Where THIS SITE renders a page preview (e.g. `/preview`). The editor appends
       * `?token=…`. Unset, a preview link points at the CMS's own redeem endpoint, which
       * answers with JSON. See `preview.ts`. */
      previewUrl?: string;
      /** Rows added to the account menu, each opening a screen of the editor. Parsed and
       * validated by `resolveAccountMenu` in `nav.ts`; see `AccountMenuItem` in `slots.ts`. */
      accountMenu?: unknown;
      /** Optional list controls this deployment turns off: `"mediaSearch"`, `"mediaFilters"`,
       * `"relationSearch"`. See `controls.ts`. */
      hideControls?: unknown;
      /** The media library's kind control: `"chips"` (default) or `"tabs"`. See `controls.ts`. */
      mediaKinds?: unknown;
      /** Topbar chrome options, e.g. `{ crumb: false }`. See `resolveTopbarOptions` in `chrome.ts`. */
      topbar?: unknown;
    };
  }
}

/** The backend the shell declared, or `undefined` when it declared none (the dev preview's
 * standalone mode). Present ⇒ the Setup screen asks for a token and nothing else. */
const BACKEND = readBackend(globalThis as BackendHost);

/** External sign-in URL, if the host configured one. When set, an
 * unauthenticated OR expired session is redirected here instead of the built-in Setup
 * screen, for deployments whose auth (magic-link, SSO, …) lives on a separate page.
 *
 * `?setup=1` forces the built-in Setup screen even when a sign-in URL is configured: the
 * bootstrap escape hatch for pasting a first-admin JWT before any account exists. */
const SIGN_IN_URL: string | undefined =
  typeof window !== "undefined" && !new URLSearchParams(window.location.search).has("setup") ? window.PRAMEN_CMS_EDITOR?.signInUrl : undefined;

/**
 * Where a deliberate sign-out sends the browser, or `undefined` for the built-in Setup screen.
 * `signOutUrl` when the shell sets one, else `signInUrl`; neither under `?setup`, the same
 * escape hatch as sign-in, and `signOutUrl` alone means nothing (it only replaces an external
 * sign-in). Pure, so the rule is tested as the editor applies it.
 */
export function signOutDestination(config: { signInUrl?: string; signOutUrl?: string } | undefined, search: string): string | undefined {
  if (!config?.signInUrl || new URLSearchParams(search).has("setup")) return undefined;
  return config.signOutUrl || config.signInUrl;
}

/** Wrap a navigation in the unsaved-changes guard: run it only if `confirm` lets it, and
 * report whether it went (a chrome that dismisses itself on click needs to know). */
export function guardNavigation(confirm: () => boolean, go: () => void): () => boolean {
  return () => {
    if (!confirm()) return false;
    go();
    return true;
  };
}

/** Drop the stale session and hand off to the external sign-in page. */
function redirectToSignIn(): void {
  clearConfig();
  location.replace(SIGN_IN_URL!);
}

/** Signing out ON PURPOSE with no external sign-in page: the built-in Setup screen comes back.
 * The token has to go from STORAGE too, not only from React state: `loadConfig` trusts what is
 * stored on every boot, so a sign-out that only reset state left the session one reload away
 * for whoever used the browser next. The backend url and tenant are kept (they are not a
 * credential, and Setup would only ask for them again). Returns the config to continue with. */
export function forgetSession(cfg: Config): Config {
  const next = { ...cfg, token: "" };
  try {
    saveConfig(next);
  } catch {
    clearConfig();
  }
  return next;
}

/** Signing out ON PURPOSE: the session is dropped the same way, but the browser goes to the
 * sign-out page when there is one. Expiry still goes to sign-in (`redirectToSignIn`): only a
 * deliberate sign-out should end the identity provider's session. */
function signOutToShell(): void {
  clearConfig();
  location.replace(signOutDestination(window.PRAMEN_CMS_EDITOR, window.location.search) ?? SIGN_IN_URL!);
}

export interface Me {
  userId?: string;
  roles?: string[];
  /** What the identity provider said about the person (`mapProfile` in `@pramen/auth`), as
   * `me` returns it. Absent on an older server and for a session that never signed in
   * through OIDC. Read by the account menu (`slots.account`). */
  profile?: AccountProfile | null;
  // `AccountProfile` is JSON too, but its optional keys keep it from being assignable to
  // `JsonValue` as written, hence the union.
  [k: string]: JsonValue | AccountProfile | undefined;
}

/**
 * `me`'s `profile`, parsed at the boundary it crosses (see `AccountProfile` in `slots.ts`).
 *
 * The value is whatever the deployment's `mapProfile` stored, from claims the provider sent,
 * so nothing about it is trusted: `name` survives only as a non-empty string and `picture`
 * only as an absolute `https:` URL, since the account menu puts it straight into an
 * `<img src>`. Every other key passes through untouched for a slot that knows what it mapped.
 */
export function parseAccountProfile(raw: unknown): AccountProfile | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { name, picture, ...rest } = raw as Record<string, JsonValue>;
  const out: AccountProfile = { ...rest };
  if (typeof name === "string" && name.trim() !== "") out.name = name.trim();
  if (typeof picture === "string" && isHttpsUrl(picture)) out.picture = picture;
  return out;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Whether the SERVER accepted this session: the answer to `me`, which is the identity it
 * resolved the bearer token to, or `null` when it resolved none.
 *
 * The editor used to decide it was signed in from the token's own `exp` claim alone, read
 * client-side. That covers exactly one way to stop being signed in. Every other way (the
 * signing secret rotated, the account deleted or deactivated, the token revoked onto the
 * denylist, a stored token from an older deployment) leaves an unexpired `exp` on a token
 * the server treats as ANONYMOUS. And anonymous is not an error here: pramen's ACL answers
 * it, so the editor mounted and rendered a shell that looked signed in and was empty.
 * `listContentTypes` and `listBlockTypes` 403 into swallowed catches, `me` comes back null,
 * so the tabs collapse to the pre-types default and the page list shows only what the public
 * can read: no error, no way back, nothing to click.
 *
 * `userId`, not truthiness of the object: `me` for an anonymous caller is `null` today, but
 * an identity carrying no subject is the same non-answer and must not read as a session.
 */
export function hasIdentity(me: Me | null | undefined): boolean {
  return typeof me?.userId === "string" && me.userId !== "";
}

interface AppContextValue {
  api: Api;
  cfg: Config;
  me: Me | null;
  isAdmin: boolean;
  /** Collections registered on the server (from `listCollections`), which drives the nav + the
   * generic list/edit routes. Empty when the server registers none. */
  collections: CollectionMeta[];
  /** Custom admin screens the CALLER may open (from `listAdminPages`): Block Kit pages a
   * project registered with `adminPage()`, and panels it registered with `adminPanel()`.
   * They render inside the editor's own chrome, at a nav position they choose, which is the
   * difference from an `extraNav` link.
   *
   * Filtered server-side by role, so there is no entry here the caller cannot open. An app
   * that registers none (or a server without the handler) leaves this empty; a failure is
   * non-fatal, exactly as with collections. */
  adminPages: AdminPageMeta[];
  /** `listCollections` / `listAdminPages` have ANSWERED (or failed, which both treat as "none").
   *
   * The two lists stay plain arrays, since every nav builder and the host dashboards read them
   * as such, but an empty array alone cannot say whether it is the answer. The routes for
   * `/collections/:slug` and `/apps/:slug` used `length === 0` to mean "still loading", so on
   * a deployment that registers no collections (or a session that may open no admin page) a
   * stale link showed "Loading…" forever instead of saying the slug is unknown. */
  collectionsReady: boolean;
  adminPagesReady: boolean;
  /** Content types registered on the server (from `listContentTypes`). More than one ⇒ each
   * gets its own nav tab and its own list route, instead of one pooled "Pages" list where a
   * page and an article sit in the same column with nothing to tell them apart.
   *
   * `null` means NOT ANSWERED YET, which is a different thing from "this deployment has
   * none" and has to be told apart from it: the whole nav shape is decided by the count, so
   * an empty array standing in for "still loading" makes every screen paint the single-type
   * layout first and correct itself a round trip later. It also swallowed failure (a 5xx,
   * or a session whose role cannot call `listContentTypes`) into the same value, leaving a
   * type route showing "Loading…" over data it already had, forever. */
  contentTypes: ContentType[] | null;
  /** The `listContentTypes` call FAILED (as opposed to answering with none). Screens that
   * cannot render without it say so and offer `refreshContentTypes` rather than pretending
   * to still be loading. */
  contentTypesFailed: boolean;
  /** Retry `listContentTypes`, wired to the retry button on those screens. */
  refreshContentTypes: () => void;
  /** What the SERVER says this deployment supports (from `listCmsCapabilities`): today,
   * its declared locales. The editor renders its i18n surface off this rather than a local
   * flag, so the UI and the data can never disagree about whether the site is multilingual. */
  cms: CmsCapabilities;
  /** `listCmsCapabilities` has answered (or failed), so `cms` is the server's answer rather
   * than the defaults. For a screen where drawing the default and then retracting it is
   * worse than waiting (Settings would show, then hide, forms a deployment refuses). */
  cmsReady: boolean;
  error: string;
  setError: (s: string) => void;
  /** Sign out, dropping the token so the config gate falls back to Setup. */
  reconfigure: () => void;
  /** Continue on a token the server just reissued (`changePassword` retires every session
   * issued before it, the caller's own included, and answers with a fresh one). Persisted
   * like the original, so a reload keeps the new session rather than the revoked one. */
  adoptToken: (token: string) => void;
  /** Ask the current screen whether it is safe to navigate away; `false` cancels.
   * `beforeunload` only covers a real page unload, so in-app navigation (the topbar, sign
   * out) would otherwise discard unsaved edits with no prompt. With no guard registered
   * this is always `true`. */
  confirmNavigation: () => boolean;
  /** Register the current screen's guard (`null` on unmount). Screens that can hold
   * unsaved edits (the page editor) register here; the root layout consults it. */
  setNavGuard: (fn: (() => boolean) | null) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

/**
 * Register this screen's unsaved-changes guard for as long as `dirty` is true.
 *
 * The five authoring screens added alongside the CMS work each hold a whole unsaved
 * document in local state (a field schema, a menu tree, a widget list) and none of them
 * registered a guard, so any topbar click discarded the work with no prompt. `PageEditor`
 * had one; nothing made that reusable, so it stayed the only screen with one.
 *
 * `beforeunload` too, for the refresh/close half. In-app navigation fires neither, which
 * is why both halves are needed and why the context guard exists at all.
 */
export function useUnsavedGuard(dirty: boolean, message: string = getI18n().t("session.unsavedChanges")): void {
  const { setNavGuard } = useApp();
  useEffect(() => {
    if (!dirty) return;
    setNavGuard(() => confirm(message));
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      setNavGuard(null);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [dirty, message, setNavGuard]);
}

export function useApp(): AppContextValue {
  const v = use(AppContext);
  if (!v) throw new Error("useApp must be used within <AppProvider>");
  return v;
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [cfg, setCfg] = useState<Config>(() => loadConfig(BACKEND));
  const [me, setMe] = useState<Me | null>(null);
  const [collections, setCollections] = useState<CollectionMeta[]>([]);
  const [adminPages, setAdminPages] = useState<AdminPageMeta[]>([]);
  const [collectionsReady, setCollectionsReady] = useState(false);
  const [adminPagesReady, setAdminPagesReady] = useState(false);
  const [contentTypes, setContentTypes] = useState<ContentType[] | null>(null);
  const [contentTypesFailed, setContentTypesFailed] = useState(false);
  const [contentTypesNonce, setContentTypesNonce] = useState(0);
  const refreshContentTypes = useCallback(() => setContentTypesNonce((n) => n + 1), []);
  const [cms, setCms] = useState<CmsCapabilities>(DEFAULT_CAPABILITIES);
  const [cmsReady, setCmsReady] = useState(false);
  const [error, setError] = useState("");
  // A usable session = somewhere to call + a token that is NOT expired. An expired token
  // counts as no session: otherwise the editor mounts and every RPC 403s into an error
  // banner. "Somewhere to call" is satisfied by a declared backend even when its url is the
  // empty string, which is the same-origin case and a perfectly good place to call.
  const authValid = Boolean(BACKEND || cfg.baseUrl) && Boolean(cfg.token) && !isTokenExpired(cfg.token);
  const api = useMemo(() => new Api(cfg, SIGN_IN_URL ? redirectToSignIn : undefined), [cfg]);

  // Unsaved-changes guard for in-app navigation. A ref, not state: the guard is read at
  // click time and re-registering it must never re-render the whole app. Both accessors are
  // stable so a screen's register effect runs once per mount.
  const navGuard = useRef<(() => boolean) | null>(null);
  const setNavGuard = useCallback((fn: (() => boolean) | null) => { navGuard.current = fn; }, []);
  const confirmNavigation = useCallback(() => navGuard.current?.() ?? true, []);

  // When an external sign-in page is configured, bounce there on boot AND the moment the
  // token expires mid-session (poll + on tab focus), so an idle editor never sits on a dead
  // session showing errors. Keyed on the token's own `exp`: the server can't distinguish an
  // expired token (rejected as anonymous → 403) from a valid token lacking a role.
  useEffect(() => {
    if (!SIGN_IN_URL) return;
    const check = () => { if (!cfg.token || isTokenExpired(cfg.token)) redirectToSignIn(); };
    check();
    const onVisible = () => { if (!document.hidden) check(); };
    const id = window.setInterval(check, 30000);
    window.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", check);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", check);
    };
  }, [cfg.token]);

  useEffect(() => {
    if (!authValid) return;
    // `me` gates the Users tab + drives Settings; a failing call is fine (leaves it {}).
    //
    // It is also the only thing that asks the server whether this session is real, so a token
    // it will not accept ends the session HERE rather than rendering an empty editor around it
    // (see `hasIdentity`). A THROWN call is not that answer (a network blip or a deployment
    // without auth handlers must not sign anyone out) and only a successful call that resolves to
    // no identity is.
    api
      .call<Me>("me")
      .then((identity) => {
        if (hasIdentity(identity)) { setMe({ ...identity, profile: parseAccountProfile(identity.profile) }); return; }
        // Same handoff the expiry poll makes: to the sign-in page when the host configured
        // one, otherwise drop the token so the built-in Setup screen comes back.
        if (SIGN_IN_URL) redirectToSignIn();
        else { clearConfig(); setCfg((c) => ({ ...c, token: "" })); }
      })
      .catch(() => setMe({}));
    // Collections drive the nav + list/edit routes. An app that registers none (or an older
    // server without the handler) just leaves the nav as-is, since a failure is non-fatal.
    api.call<CollectionMeta[]>("listCollections")
      .then(setCollections)
      .catch(() => setCollections([]))
      .finally(() => setCollectionsReady(true));
    // Same shape, same tolerance: an app that registers no Block Kit pages, or a server
    // without the handler, just leaves the nav as it was.
    api.listAdminPages()
      .then(setAdminPages)
      .catch(() => setAdminPages([]))
      .finally(() => setAdminPagesReady(true));
    // A server older than this handler leaves the monolingual default, which is the safe
    // way round: the i18n surface stays hidden rather than half-rendered. Merged OVER the
    // defaults, not substituted for them, so a capability the server does not know about
    // reads as its (closed) default rather than `undefined`.
    api
      .call<Partial<CmsCapabilities>>("listCmsCapabilities")
      .then((r) => {
        setCms({ ...DEFAULT_CAPABILITIES, ...r });
        api.declareOptionSources(r?.optionSources);
      })
      .catch(() => {
        setCms(DEFAULT_CAPABILITIES);
        api.declareOptionSources([]);
      })
      .finally(() => setCmsReady(true));
  }, [api, authValid]);

  // Drives the per-type nav + list routes. A failure falls back to the single pooled "Pages"
  // tab (the layout before types had tabs of their own) but is RECORDED, so a screen that
  // genuinely cannot render without the list (the per-type route) can say the call failed and
  // offer a retry instead of claiming to still be loading. Its own effect so that retry
  // re-runs THIS call and not `me`/`listCollections`/the capability probe alongside it.
  useEffect(() => {
    if (!authValid) return;
    let live = true;
    api
      .listContentTypes()
      .then((r) => { if (live) { setContentTypes(r); setContentTypesFailed(false); } })
      .catch(() => { if (live) { setContentTypes([]); setContentTypesFailed(true); } });
    return () => { live = false; };
  }, [api, authValid, contentTypesNonce]);

  if (!authValid) {
    // Configured external sign-in → hand off (the boot effect above navigates). Otherwise
    // fall back to the built-in Setup screen (paste a JWT).
    return SIGN_IN_URL ? null : <Setup cfg={cfg} onSave={(c) => { saveConfig(c); setCfg(c); }} />;
  }

  const value: AppContextValue = {
    api,
    cfg,
    me,
    isAdmin: (me?.roles ?? []).includes("admin"),
    collections,
    adminPages,
    collectionsReady,
    adminPagesReady,
    contentTypes,
    contentTypesFailed,
    refreshContentTypes,
    cms,
    cmsReady,
    error,
    setError,
    confirmNavigation,
    setNavGuard,
    reconfigure: () => {
      if (SIGN_IN_URL) { signOutToShell(); return; }
      setMe(null); setError(""); setCfg(forgetSession(cfg));
    },
    adoptToken: (token: string) => {
      const next = { ...cfg, token };
      try { saveConfig(next); } catch { /* storage unavailable: the session still lives in state */ }
      setCfg(next);
    },
  };
  return <AppContext value={value}>{children}</AppContext>;
}

function Setup({ cfg, onSave }: { cfg: Config; onSave: (c: Config) => void }) {
  const [c, setC] = useState(cfg);
  const { t } = useI18n();
  return (
    <CenteredCard>
      {/* `SETUP_TITLE`, not `BRAND.title`: this screen has always read "… cms editor", and
          the default has to render byte-identical to before the brand seam existed. */}
      <h1 className="mb-4 text-display text-fg">
        {BRAND.name} <span className="text-fg-subtle">{SETUP_TITLE}</span>
      </h1>
      {/* Two screens, because there are two things a deployment can leave unanswered. When
          the shell declared a backend there is nothing to point at: asking for a URL that
          is already known invites someone to type the mount path instead of the origin and
          get a stream of "non-JSON response" back. */}
      <p className="mb-6 text-sm text-fg-muted">
        {BACKEND ? t("setup.intro") : rich(t("setup.introWithWorker"), { code: (s) => <code>{s}</code> })}
      </p>
      <div className="flex flex-col gap-4">
        {BACKEND ? null : (
          <>
            <Input label={t("setup.baseUrl")} value={c.baseUrl} onChange={(baseUrl) => setC({ ...c, baseUrl })} placeholder="https://your-worker.workers.dev" />
            <Input label={t("setup.tenant")} value={c.tenant} onChange={(tenant) => setC({ ...c, tenant })} placeholder="main" />
          </>
        )}
        <Input label={t("setup.token")} value={c.token} onChange={(token) => setC({ ...c, token })} placeholder="eyJ…" />
        <Button className="mt-2 w-full" onPress={() => onSave(c)} isDisabled={(!BACKEND && !c.baseUrl) || !c.token}>
          {t("setup.connect")}
        </Button>
      </div>
    </CenteredCard>
  );
}
