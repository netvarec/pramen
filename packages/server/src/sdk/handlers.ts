// Handler factories: `query()` and `mutation()`. A query reads; a mutation is
// wrapped in BEGIN/COMMIT by the dispatcher and
// rolls back on throw (see runtime/dispatch.ts).

import type { Db } from "../runtime/db";
import type { Driver } from "../runtime/driver";
import type { Kv } from "../runtime/kv";
import type { Mail } from "../runtime/mail";
import type { Queue } from "../runtime/queue";
import type { Identity } from "./acl";
import type { Files } from "./files";
import type { SchemaDef } from "./schema";
import type { JsonValue } from "./infer";

/** The Worker/DO environment as an open, read-only bag: Cloudflare bindings (KV, R2,
 * D1, Queues, …) alongside vars and secrets. Deliberately open and opaque: an app
 * declares its own bindings, so the value type cannot be enumerated here; read a value
 * and narrow it at the use site (`ctx.env.STRIPE_SECRET_KEY as string`). */
export type EnvBag = Readonly<Record<string, unknown>>;

export interface HandlerContext<S extends SchemaDef = SchemaDef> {
  /** Schema-typed repository: find/insert/update/delete inferred from S. */
  readonly db: Db<S>;
  /** Project KV: global (cross-tenant) config/flags/cache. Not per-tenant
   * (that's db) and not transactional. */
  readonly kv: Kv;
  /** Per-tenant file storage: mint signed upload/download urls, head/delete blobs.
   * Bytes flow through the Worker /files/* route, never through the DO. */
  readonly files: Files;
  /** Send email: `ctx.mail.send({ to, subject, text/html })`. On Cloudflare this is
   * Cloudflare Email Sending (the `send_email` binding); off-platform / unconfigured it
   * captures instead of sending. Prefer enqueuing the send as a task (see `ctx.tasks`)
   * so it runs off the single-writer write path. */
  readonly mail: Mail;
  /** The Worker/DO environment: bindings (KV, R2, DB, …) plus vars and secrets
   * (AUTH_SECRET, plus anything in wrangler.jsonc / .dev.vars / `wrangler secret`).
   * Use it to call external services from handlers: Cloudflare bindings (e.g. the
   * `send_email` binding for Cloudflare Email Sending) or third-party APIs (Stripe, …). Loosely typed;
   * cast a value at the use site, e.g. `ctx.env.STRIPE_SECRET_KEY as string`. */
  readonly env: EnvBag;
  /** Resolved identity for this request (null = anonymous). */
  readonly identity: Identity | null;
  /** The tenant this request is for (the `x-pramen-tenant` value; `"main"` by default).
   * Server-resolved, never caller-supplied, so it is safe to embed in a signed capability. */
  readonly tenant: string;
  /** Which substrate is serving this request: `"do"` (a Durable Object) or `"d1"`. Only
   * the DO path has a stub the Worker can call back into, so a handler minting a
   * capability redeemed through `callPrivileged` must refuse on `"d1"`. */
  readonly store: "do" | "d1";
  /** Deferred side-effects (a transactional outbox). `tasks.enqueue` persists a task
   * row in the SAME transaction as a mutation (atomic with the data write); a drainer
   * runs the matching `app.tasks` handler after commit, off the write path, with
   * retry. For notification email, webhooks, etc. See `app.tasks`. */
  readonly tasks: Tasks;
  /** Enqueue onto a native Cloudflare Queue: `ctx.queue.send("jobs", body)`. Unlike
   * `ctx.tasks` (a transactional outbox, atomic with the mutation, drained in-process),
   * a queue send is NOT transactional with the write but is higher-throughput, with
   * platform-native batching/retry/DLQ and a consumer that may live in another Worker.
   * Declare queues in oblaka.ts; consume them via `app.queues`. */
  readonly queue: Queue;
}

/** Context handed to each `app.bootstrap` function. A privileged, SYSTEM-scoped `Db` (ACL
 * bypassed) plus the raw driver, available once schema migration has run on boot. Use it to
 * reconcile CODE-DEFINED reference data (content types, block types, roles, feature flags)
 * into the store, so a fresh / reprovisioned database converges to what the repo declares
 * instead of depending on rows someone created by hand. */
export interface BootstrapContext<S extends SchemaDef = SchemaDef> {
  /** System-scoped Db (ACL bypassed), scoped to `partition`. */
  readonly db: Db<S>;
  /** Raw driver, for `driver.transaction(...)` or bespoke SQL. */
  readonly driver: Driver;
  readonly schema: S;
  /** The partition being booted. On the DO path bootstrap runs ONLY for the default
   * partition (reference data lives there); on the D1 path it is always the default. */
  readonly partition: string;
  /** The Worker/DO environment: bindings, vars and secrets, as a handler's `ctx.env` sees
   * it. Reference data is not always unconditional: a seed that belongs in local dev and
   * nowhere else (a demo account with a known password) has to be able to READ the flag that
   * says which it is, and a boot-time reconciler has no request to carry one. Without this
   * the only gates available were "always" and "never". */
  readonly env: EnvBag;
  /** Say that this pass did NOT fully converge (some definition failed), WITHOUT throwing.
   * The boot then records no fingerprint (#100) and the next boot runs this reconciler again.
   * Prefer it to a throw once anything was written: on the DO store each reconciler runs in a
   * transaction and a throw rolls back everything it did converge. */
  readonly markIncomplete?: (reason: string) => void;
}

/** An idempotent reconcile run once after `migrate()` on each boot (a DO's first fetch, or a
 * Worker/D1 isolate init). It MUST be safe to run repeatedly: upsert by a stable key, never
 * blind-insert. A thrown error is logged and swallowed so a broken reconcile can't brick a
 * tenant's boot; it simply retries on the next boot. Set as `app.bootstrap`. */
export type BootstrapFn = ((ctx: BootstrapContext) => void | Promise<void>) & {
  /**
   * A digest of everything this reconciler converges from (its definitions, its own code).
   * Declare it and the boot may SKIP the reconciler while the stored boot fingerprint matches
   * (`runtime/boot-fingerprint.ts`, #100): an unchanged store then boots with one read
   * instead of re-reading every row it owns. It must change whenever what the reconciler
   * would write changes. Leave it out when the outcome depends on something it can't cover
   * (`env`, the time, rows someone else edits): such a reconciler runs on every boot.
   *
   * A reconciler that declares one must report when it could not converge, with
   * `ctx.markIncomplete` (or a throw before it wrote anything), so the boot does not record a
   * fingerprint over a half-converged store.
   */
  readonly fingerprint?: string;
};

/** Context handed to a data migration's `up()`. Same privileged, SYSTEM-scoped shape as
 * `BootstrapContext` (ACL bypassed, triggers suppressed) but scoped to the migration's
 * own `partition`: each partition-DO runs its own partition's migrations, so `db`/`driver`
 * here address exactly that DO's tables. */
export interface MigrationContext<S extends SchemaDef = SchemaDef> {
  /** System-scoped Db (ACL bypassed), triggers suppressed, scoped to `partition`. */
  readonly db: Db<S>;
  /** Raw driver. A bulk `UPDATE`/`INSERT … SELECT` is usually the right tool for a
   * backfill; going row-by-row through `db` on a large table is what blows the DO's
   * wall-clock budget. */
  readonly driver: Driver;
  readonly schema: S;
  /** The partition this migration is running (and being recorded) under. */
  readonly partition: string;
}

/** One imperative, ORDERED, recorded-once transformation of existing DATA: the half a
 * declarative diff cannot express: split a column, backfill the nullable column `ADD COLUMN`
 * just created, rewrite units, normalize a `t.json()` blob after its shape changed.
 *
 * The deliberate inverse of `BootstrapFn` on every axis that matters: it runs ONCE ever
 * (recorded in `_pramen_migrations` keyed by `(id, partition)`), so it need NOT be
 * idempotent (a backfill that would double a value on a second run is exactly what this
 * exists for; and a throw is NOT swallowed. It fails CLOSED: no ledger row, the boot does
 * not complete, the request fails, and the migration is retried on the tenant's next fetch.
 * Silently marking a half-finished backfill as done is the one outcome worth bricking a
 * boot to avoid.
 *
 * Runs after `migrate()` (so the column exists) and before `app.bootstrap`. There are no
 * DOWN migrations. Set as `app.migrations`. */
export interface DataMigration {
  /** Stable, unique, never reused: this is the ledger key. Deleting an id from the array
   * does NOT un-apply it; and a cold tenant is unmigrated until touched, so an id can only
   * be pruned once EVERY live tenant reports it applied (`pramen migrations status
   * --all-tenants`). */
  id: string;
  /** Restrict to one partition; default = the default partition. Only that partition's DO
   * runs it (its tables live in no other DO). The D1 store is one shared database with no
   * partition split, so there every migration runs, still recorded under this key. */
  partition?: string;
  up(ctx: MigrationContext): void | Promise<void>;
}

/** The deferred-side-effects facade handed to handlers as `ctx.tasks`. */
export interface Tasks {
  /** Enqueue a task to run after commit. `kind` selects the `app.tasks` handler;
   * `payload` is JSON-serialized. `delayMs` defers when it becomes due. */
  enqueue(opts: { kind: string; payload?: unknown; delayMs?: number; key?: string }): Promise<void>;
}

/** Idempotency metadata for a task delivery. `id` is stable across retries, so record it
 * to dedupe the rare duplicate (delivery is at-least-once). `attempts` is 1-based. */
export interface TaskMeta {
  id: string;
  attempts: number;
}

/** An app task handler: runs a deferred side effect for one `kind` (e.g. send an
 * email via `ctx.env.EMAIL`). Throwing schedules a retry (capped, then dead-lettered).
 * Receives a privileged, system-scoped context plus the task's idempotency `meta`.
 * Register handlers in `app.tasks`. */
export type TaskHandler = (ctx: HandlerContext, payload: unknown, meta: TaskMeta) => void | Promise<void>;
/** Map of `kind` → handler. Set as `app.tasks`; drained by the DO alarm / a Cron. */
export type AppTaskMap = Record<string, TaskHandler>;

export type HandlerKind = "query" | "mutation";

/** Authorization required to CALL a handler, enforced BEFORE its body runs. This is
 * distinct from the row-level ACL (which gates `ctx.db`): use it to gate handlers that
 * touch `ctx.kv`/`ctx.env`/`ctx.mail`/`ctx.tasks` directly: those bypass the ACL, so an
 * un-gated such handler is callable by anyone (incl. anonymous) on an open tenant. Forms:
 *   - `"authenticated"`: any non-anonymous caller (identity != null)
 *   - `string[]`: the caller must hold one of these roles
 *   - `(identity) => boolean`: a custom predicate
 * Absent ⇒ open (the prior behavior; a `ctx.db` handler is still ACL-gated).
 *
 * `callPrivileged` is NOT exempt: it sends an ordinary identity (`{ roles: ["admin"] }` by
 * default, or whatever `roles` it is given) and `dispatch` runs this same check for it. So
 * a SYSTEM-only handler is one gated on a role no issued token carries, which the privileged
 * caller then presents. NOT `auth: []`, which is satisfied by nobody at all and is refused
 * at boot by {@link validateHandlerAuth}. */
export type HandlerAuth = "authenticated" | readonly string[] | ((identity: Identity | null) => boolean);

/**
 * Warn about a handler whose `auth` no caller can ever satisfy: an EMPTY role list.
 *
 * `auth: []` reads as "system-only: unreachable over /rpc, but still reachable from inside
 * the Worker", and it does not mean that. `callPrivileged` does not bypass the gate: it
 * sends an ordinary identity (`{ roles: ["admin"] }` by default) and `dispatch` runs the
 * same check for it as for anyone. `[]` is truthy, so the gate runs, and `[].some(...)` is
 * false for every identity, so the handler is unreachable FULL STOP.
 *
 * That is a silent failure worth surfacing: nothing throws at declaration, the handler simply
 * 403s forever, and the caller is usually a pre-auth route that swallows the status into a
 * generic message. `@pramen/auth`'s OIDC sign-in shipped this way: every login failed at the
 * user upsert with "Sign-in could not be completed", and the test asserting the handler's
 * `auth` was `[]` passed the whole time.
 *
 * A WARNING and not a throw, deliberately. `createPramen` runs at the Worker entry's module
 * scope, so a throw here fails EVERY request (`/files/*`, `/media/*`, public routes, the
 * whole site) not merely the handler that is misconfigured. And an empty list is not always
 * a mistake: `@pramen/cms` builds `auth` from its caller's `editorRoles`/`reviewerRoles`, so
 * an app that passes `reviewerRoles: []` to switch the review workflow off produces one on
 * purpose. Taking a deployment down over that is out of all proportion to the defect.
 */
export function validateHandlerAuth(handlers: HandlerMap | undefined): string[] {
  const dead: string[] = [];
  for (const [name, handler] of Object.entries(handlers ?? {})) {
    if (Array.isArray(handler.auth) && handler.auth.length === 0) dead.push(name);
  }
  if (dead.length > 0) {
    console.warn(
      `pramen: handler(s) ${dead.join(", ")} declare \`auth: []\`, which no caller can satisfy, not even ` +
        `callPrivileged, which sends an ordinary identity through the same gate. They will 403 for everyone. ` +
        `If that is deliberate, say so with \`auth: () => false\`. For a SYSTEM-only handler, gate it on a ` +
        `\`__\`-prefixed role (stripped from every verified token, so only the Worker can present it) and have ` +
        `the privileged caller pass it: \`auth: ["__my_system"]\` + \`callPrivileged({ name, roles: ["__my_system"] })\`. ` +
        `To leave a handler open, omit \`auth\`.`,
    );
  }
  return dead;
}

/** Warn (never throw, for the same reason as `validateHandlerAuth`) about a handler that
 * enqueues a task kind `app.tasks` has no handler for. Returns the missing kinds. */
export function validateHandlerTasks(handlers: HandlerMap | undefined, tasks: AppTaskMap | undefined): string[] {
  const have = new Set(Object.keys(tasks ?? {}));
  const missing = new Set<string>();
  const by: string[] = [];
  for (const [name, handler] of Object.entries(handlers ?? {})) {
    const lacking = (handler.requiresTasks ?? []).filter((k) => !have.has(k));
    if (lacking.length > 0) by.push(name);
    for (const k of lacking) missing.add(k);
  }
  if (missing.size > 0) {
    console.warn(
      `pramen: handler(s) ${by.join(", ")} enqueue task(s) ${[...missing].join(", ")} but \`app.tasks\` has no handler for them, ` +
        `so each queued task will retry and then dead-letter. Add the task handlers to \`app.tasks\`.`,
    );
  }
  return [...missing];
}

/** Evaluate a handler's `auth` requirement against the caller's identity. */
export function authorizeHandler(auth: HandlerAuth, identity: Identity | null): boolean {
  if (auth === "authenticated") return identity != null;
  if (typeof auth === "function") return auth(identity);
  if (!identity) return false; // a role list can never be satisfied by an anonymous caller
  const roles = Array.isArray(identity.roles) ? identity.roles : [];
  const held = identity.role ? [identity.role, ...roles] : roles;
  return auth.some((r) => held.includes(r));
}

export interface Handler<I = unknown, O = unknown> {
  readonly kind: HandlerKind;
  // Stored handlers are schema-agnostic; createApp() binds the typed surface.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly run: (ctx: HandlerContext<any>, input: I) => O | Promise<O>;
  /** Optional boundary validator: parse/validate the raw request input, throwing
   * to reject (surfaced as a 400). Its return type fixes the handler's input. */
  readonly input?: (raw: JsonValue) => unknown;
  /** Optional DO partition this handler runs in (static, server-side). The Worker
   * routes the request to the matching partition-DO before dispatch. Absent ⇒ the
   * default partition (routed to the bare tenant key). */
  readonly partition?: string;
  /** Optional call-authorization, enforced before the handler runs (see HandlerAuth). */
  readonly auth?: HandlerAuth;
  /** Task kinds this handler enqueues and so needs handlers for in `app.tasks`. Checked at
   * boot by `validateHandlerTasks`: a missing one is otherwise silent until the outbox
   * dead-letters the task days later. */
  readonly requiresTasks?: readonly string[];
  /** The handler returns `{ token }`: a fresh session for the CALLER, replacing the one it was
   * called with (`refreshSession`, `changePassword`). On a call authenticated by the session
   * cookie (`AUTH_COOKIE`), the Worker re-sets the cookie to that token, provided it verifies
   * as a session of the same user: otherwise the cookie would keep the old, possibly retired,
   * token and the next call would sign the user out. Never starts a session (an anonymous call,
   * a login, sets no cookie: that stays the app's route with `sessionCookie`). */
  readonly issuesSession?: boolean;
}

export interface HandlerOpts<I> {
  input?: (raw: JsonValue) => I;
  /** DO partition this handler runs in. Absent ⇒ the default partition. */
  partition?: string;
  /** Authorization to CALL this handler (see HandlerAuth), to gate non-`ctx.db` handlers. */
  auth?: HandlerAuth;
  /** Task kinds this handler enqueues; see `Handler.requiresTasks`. */
  requiresTasks?: readonly string[];
  /** The handler returns a replacement session for the caller; see `Handler.issuesSession`. */
  issuesSession?: boolean;
}

// Standalone (schema-agnostic) handler factories. Prefer createApp(schema) for a
// typed ctx.db; these remain for untyped/ad-hoc use.
export function query<I = unknown, O = unknown>(
  run: (ctx: HandlerContext, input: I) => O | Promise<O>,
  opts?: HandlerOpts<I>,
): Handler<I, O> {
  return { kind: "query", run, input: opts?.input, partition: opts?.partition, auth: opts?.auth, requiresTasks: opts?.requiresTasks, issuesSession: opts?.issuesSession };
}

export function mutation<I = unknown, O = unknown>(
  run: (ctx: HandlerContext, input: I) => O | Promise<O>,
  opts?: HandlerOpts<I>,
): Handler<I, O> {
  return { kind: "mutation", run, input: opts?.input, partition: opts?.partition, auth: opts?.auth, requiresTasks: opts?.requiresTasks, issuesSession: opts?.issuesSession };
}

// Registry of handlers keyed by RPC name. Uses `any` for the per-handler input/
// output so handlers with concrete, differing signatures remain assignable
// (a precise union would break under contravariance).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type HandlerMap = Record<string, Handler<any, any>>;
