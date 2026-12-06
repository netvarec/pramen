// PramenDOBase: the database. One instance per tenant (see worker.ts routing).
// Holds the SQLite store in-process, applies the schema on boot, dispatches
// handler RPCs over HTTP, and serves live queries over WebSockets. The concrete,
// app-bound class is produced by pramenDO(app) (and createPramen): the DO can't
// take constructor args beyond (ctx, env), so the app is closed over.
//
// ACL: policies are compiled once on boot. Identity is resolved by the Worker
// and forwarded in the X-Pramen-Identity header. For HTTP it's per request; for a
// WebSocket it's fixed at connect time and stored on the socket, so live queries
// are evaluated per-identity (row-level scopes apply to pushes too).
//
// Reactivity: the DO is the single writer, so it sees every mutation. After a
// mutation commits we re-run each subscription whose read-set intersects the
// written tables, but push only when that subscription's result actually changed
// (digest diff). Connections use Hibernatable WebSockets; per-socket state
// (identity + subscriptions) is stored via serializeAttachment().

import { DurableObject } from "cloudflare:workers";
import { migrate } from "./runtime/migrate";
import { dispatch, tasksFacade, bindTasks } from "./runtime/dispatch";
import { createMail } from "./runtime/mail";
import { createQueue } from "./runtime/queue";
import { ensureOutbox, drainOutbox, listTasks } from "./runtime/outbox";
import { bootFingerprint, bootFingerprintMatches, claimFullBoot, forceFullBoot, recordBootFingerprint } from "./runtime/boot-fingerprint";
import { appliedMigrations, migrationsForPartition, runDataMigrations as runPendingDataMigrations } from "./runtime/data-migrations";
import { Db } from "./runtime/db";
import { digest } from "./runtime/digest";
import { compileAcl, type AclContext, type CompiledAcl } from "./runtime/acl";
import { DoSqliteDriver, type Driver } from "./runtime/driver";
import { BadRequest, Unauthorized, toResponse, toWsError } from "./runtime/errors";
import { Kv, isIdentityRevoked } from "./runtime/kv";
import { registryKey } from "./runtime/registry";
import { isWebSocketUpgrade } from "./request-auth";
import { DEFAULT_PARTITION } from "./sdk/schema";
import { createFiles, R2Adapter, type Files } from "./runtime/storage";
import type { Identity } from "./sdk/acl";
import type { HandlerContext } from "./sdk/handlers";
import type { PramenApp } from "./pramen";
import type { ClientMsg, ServerMsg, Subscription } from "./runtime/protocol";
import type { BootstrapFn, EnvBag } from "./sdk/handlers";
import type { JsonValue } from "./sdk/infer";

/** Durable per-socket state, kept SMALL and stable, since it rides the WebSocket
 * attachment which workerd caps at ~2 KB. Only auth/routing identity lives here so it
 * survives hibernation; the (potentially large) subscription list does NOT. See
 * `subsBySocket`. */
interface SocketAttachment {
  identity: Identity | null;
  /** Tenant fixed at connect time (survives hibernation via the attachment). */
  tenant: string;
  /** Partition fixed at connect time (read from x-pramen-partition at upgrade);
   * survives hibernation via the attachment, like `tenant`. */
  partition: string;
  /** Whether this socket had any live subscription. One bit, not the list: the list is
   * far too big for the attachment, but this is enough to tell "subscribed to nothing"
   * apart from "subscriptions lost to hibernation", which otherwise look identical and
   * silently kill every push on the socket. See `subsFor`. */
  subscribed?: boolean;
}

export interface DoEnv {
  /** Project KV: tenant registry (`tenant:`) + handler ctx.kv (`app:`). */
  KV: KVNamespace;
  /** R2 bucket backing ctx.files + the Worker /files/* route. */
  FILES: R2Bucket;
  /** HMAC secret for signing file upload/download tokens (falls back to AUTH_SECRET). */
  FILES_SECRET?: string;
  /** Bearer-JWT secret; also the fallback for signing file tokens. */
  AUTH_SECRET?: string;
  /** "true" to apply destructive schema migrations (drop/rebuild/type-change). Off by
   * default, since data-loss is gated behind this explicit opt-in. */
  PRAMEN_ALLOW_DESTRUCTIVE?: string;
  /** "true" ignores a matching boot fingerprint and runs the full boot (#100): the escape hatch
   * after a rollback across #100 or a hand edit the fingerprint cannot see. */
  PRAMEN_FULL_BOOT?: string;
  /** `"d1"` = the deployment's data lives in D1 and this DO serves no sockets (see the upgrade). */
  PRAMEN_STORE?: string;
}

/** Per-socket subscription cap, which bounds memory and per-mutation re-run cost. */
const MAX_SUBSCRIPTIONS = 64;

/** WebSocket close code for an auth failure (RFC 6455 leaves 4000-4999 to the app;
 * 4401 mirrors HTTP 401). Sent when a socket's token has expired since upgrade. */
const WS_CLOSE_UNAUTHORIZED = 4401;

/** Application close code for "this socket's subscriptions did not survive hibernation".
 * Sent so the client reconnects and replays them, which it already does on any close. */
const WS_CLOSE_RESUBSCRIBE = 4410;

export class PramenDOBase extends DurableObject<DoEnv> {
  private readonly app: PramenApp;
  private readonly acl: CompiledAcl;
  private readonly kv: Kv;
  private readonly driver: Driver;
  private registered = false;
  /** Tenant this DO serves (one per idFromName). Learned from the Worker-forwarded
   * x-pramen-tenant header; defaults to "main". */
  private tenant = "main";
  /** Partition this DO serves (one per idFromName(partitionDoName)). Learned from the
   * Worker-forwarded x-pramen-partition header on the first fetch; defaults to the
   * default partition (a single-partition app, or a stray request with no header). */
  private partition = DEFAULT_PARTITION;
  /** Boot migration runs on the FIRST fetch (once the partition is known), not in the
   * constructor. See `ensureMigrated`. Guards against re-running. */
  private migrated = false;
  private files?: Files;
  /** Have we persisted (tenant, partition) to DO storage this instance? They're
   * persisted so a COLD alarm wake (no request header) can build a correctly-scoped
   * task context: a DO can't introspect its own idFromName. */
  private identityPersisted = false;
  private identityLoaded = false;
  /** Live subscriptions per socket, held IN MEMORY, not in the WS attachment. The
   * attachment is capped at ~2 KB by workerd, and 64 subs (each with arbitrary input
   * JSON + a read-set + digest) blow past that well before MAX_SUBSCRIPTIONS. The
   * tradeoff: this map is lost on DO hibernation/eviction. That is NOT self-healing:
   * a hibernated socket stays OPEN, so the client sees no close, never replays, and
   * every push to it is silently dropped forever. `subscribed` on the attachment is the
   * one bit that survives to detect it; `subsFor` turns that into a close, and the close
   * into a replay. Keyed by the WebSocket object; cleaned up in webSocketClose. */
  private readonly subsBySocket = new Map<WebSocket, Subscription[]>();
  /** The tail of each socket's frame chain (see `webSocketMessage`). In memory only: a
   * fresh instance after hibernation starts every chain empty, which is all it needs. */
  private readonly frameTail = new WeakMap<WebSocket, Promise<void>>();

  constructor(ctx: DurableObjectState, env: DoEnv, app: PramenApp) {
    super(ctx, env);
    this.app = app;
    this.acl = compileAcl(this.app.acl ?? []);
    this.kv = new Kv(env.KV); // app:-prefixed, handed to handlers as ctx.kv

    // The data layer runs over a Driver. The DO's store is its own in-process SQLite;
    // the D1 substrate (D1Driver) lives in the Worker (the "Worker + D1, no DO" path).
    this.driver = new DoSqliteDriver(ctx.storage);

    // NOTE: the boot migration is NOT run here. The constructor cannot know which
    // partition this DO serves: that arrives in the x-pramen-partition header on the
    // first request, after construction. Migrating the full schema here would create
    // OTHER partitions' tables in this DO (defeating partition isolation), so we defer
    // the partition-scoped migrate() to the first fetch (`ensureMigrated`), guarded by
    // ctx.blockConcurrencyWhile so concurrent first requests can't double-migrate.
  }

  // Reconcile this partition's tables with the schema before the first request is
  // served. Runs once per DO lifetime: the `migrated` flag + blockConcurrencyWhile
  // serialize concurrent first fetches (the platform queues other requests while the
  // block runs), so two in-flight first requests can't both migrate. Scoped to
  // this.partition: only this partition's tables are created/altered (migrate()
  // never touches other partitions' tables). Wrapped in a transaction so a partial
  // migration can't leave a half-rebuilt table. This preserves the single-partition
  // (default) behavior exactly: a default DO migrates its full default-partition
  // schema, just lazily on first touch instead of in the constructor.
  private async ensureMigrated(): Promise<void> {
    if (this.migrated) return;
    const allowDestructive = this.env.PRAMEN_ALLOW_DESTRUCTIVE === "true";
    const partition = this.partition;
    await this.ctx.blockConcurrencyWhile(async () => {
      if (this.migrated) return; // a concurrent first request already migrated
      // Same fast path as the D1 boot (#100), scoped like everything else here: this
      // partition's tables and migrations, reconcilers only on the default partition.
      const fp = await bootFingerprint({
        schema: this.app.schema,
        partition,
        migrations: migrationsForPartition(this.app.migrations ?? [], partition),
        bootstrap: partition === DEFAULT_PARTITION ? (this.app.bootstrap ?? []) : [],
      });
      if (!forceFullBoot(this.env) && (await bootFingerprintMatches(this.driver, fp))) {
        await this.runBootstrap(fp.alwaysRun);
        this.migrated = true;
        return;
      }
      const report = await this.driver.transaction(() => migrate(this.driver, this.app.schema, { allowDestructive, partition }));
      const claim = await claimFullBoot(this.driver, fp);
      await this.runDataMigrations(); // imperative, recorded backfills for THIS partition
      await ensureOutbox(this.driver); // the deferred-tasks table (internal, all partitions)
      const converged = await this.runBootstrap(); // converge code-defined reference data (default partition only)
      if (converged && report.skipped.length === 0) await recordBootFingerprint(this.driver, fp, claim);
      this.migrated = true;
    });
  }

  // Run this partition's pending app.migrations once, right after migrate() (so a backfill
  // sees the column ADD COLUMN just created) and before bootstrap. Unlike runBootstrap this
  // is NOT default-partition-only: a partition's rows live in ITS DO, so each partition-DO
  // runs its own partition's migrations against its own tables.
  //
  // It deliberately does NOT swallow errors, which is the one place it diverges from
  // runBootstrap. A bootstrap reconciler is idempotent and retried every boot, so logging a
  // failure and carrying on is safe; a data migration is a ONE-SHOT transformation of user
  // rows, and swallowing a half-finished backfill would leave the store silently corrupt
  // AND (via the ledger row it never wrote) look unmigrated forever. Failing closed brings
  // the tenant's first fetch down instead, and the migration retries on the next one.
  private async runDataMigrations(): Promise<void> {
    const migrations = this.app.migrations;
    if (!migrations?.length) return;
    const db = new Db(
      this.driver,
      { acl: this.acl, identity: { roles: ["admin"] }, system: true, partition: this.partition, schema: this.app.schema, suppressTriggers: true },
      this.app.schema,
    );
    await runPendingDataMigrations(this.driver, migrations, {
      partition: this.partition,
      makeContext: (partition) => ({ db, driver: this.driver, schema: this.app.schema, partition }),
    });
  }

  // Run app.bootstrap() once per DO lifetime, right after migration and inside the same
  // blockConcurrencyWhile block, so the first request sees a converged store and two
  // concurrent first fetches can't double-run it. Default partition ONLY: reference data
  // (content types, roles, …) lives in the default partition, and a non-default DO doesn't
  // own those tables (a write would trip assertInPartition). A failing reconciler is logged
  // and swallowed, unlike migrate(), it must never brick a tenant's boot; it retries next
  // boot. Uses a SYSTEM-scoped Db (ACL bypassed) with triggers suppressed (a boot-time seed
  // shouldn't fan out reactive side-effects).
  // Returns whether every reconciler finished (the boot records its fingerprint only then).
  private async runBootstrap(fns: readonly BootstrapFn[] = this.app.bootstrap ?? []): Promise<boolean> {
    if (!fns.length || this.partition !== DEFAULT_PARTITION) return true;
    const db = new Db(
      this.driver,
      { acl: this.acl, identity: { roles: ["admin"] }, system: true, partition: this.partition, schema: this.app.schema, suppressTriggers: true },
      this.app.schema,
    );
    // Only reconcilers the fingerprint vouches for decide it (see the D1 runner).
    let ok = true;
    for (const fn of fns) {
      const counts = typeof fn.fingerprint === "string";
      const markIncomplete = (reason: string) => {
        if (counts) ok = false;
        console.warn(`[pramen] bootstrap incomplete (partition=${this.partition}): ${reason}`);
      };
      try {
        await this.driver.transaction(() => Promise.resolve(fn({ db, driver: this.driver, schema: this.app.schema, partition: this.partition, env: this.envBag, markIncomplete })));
      } catch (e) {
        if (counts) ok = false;
        console.error(`[pramen] bootstrap failed (partition=${this.partition}):`, e);
      }
    }
    return ok;
  }

  override async fetch(request: Request): Promise<Response> {
    const tenantHeader = request.headers.get("x-pramen-tenant");
    if (tenantHeader) this.tenant = tenantHeader;
    // Learn the partition before the boot migration so it migrates the right subset.
    // Absent header (shouldn't happen post-routing) -> default partition.
    const partitionHeader = request.headers.get("x-pramen-partition");
    if (partitionHeader) this.partition = partitionHeader;

    // READ-ONLY PROBE, answered before the boot. Everything below this line migrates:
    // ensureMigrated() runs migrate(), the data migrations and bootstrap. Answering the
    // ledger after that would make `pramen migrations status` apply every pending backfill
    // as a side effect of ASKING: it could never report PENDING, and `--all-tenants`
    // (advertised as the read-only "is it safe to prune?" check) would silently migrate the
    // whole fleet. Reads no table it might have to create; see handleMigrations.
    if (new URL(request.url).pathname === "/__migrations") return this.handleMigrations();

    await this.ensureMigrated();
    await this.ensureRegistered(request);
    // Persist (tenant, partition) once per instance so a cold alarm can rebuild the
    // right task context (it has no request header to learn them from). Stored in the
    // SQL store (_pramen_meta), NOT ctx.storage.put, since mixing the KV-style storage API
    // with raw `PRAGMA` trips workerd's DO SQLite authorizer (SQLITE_AUTH).
    if (!this.identityPersisted) {
      await this.driver.exec(
        `INSERT OR REPLACE INTO _pramen_meta (key, value) VALUES (?, ?), (?, ?)`,
        ["_pramen_tenant", this.tenant, "_pramen_partition", this.partition].map((v) => this.driver.dialect.encode(v)),
      );
      this.identityPersisted = true;
      this.identityLoaded = true;
    }

    const path = new URL(request.url).pathname;
    if (path === "/__recover") return this.handleRecover(request);
    if (path === "/__schema") return this.handleSchema();
    if (path === "/__admin/data") return this.handleAdminData(request);
    if (path === "/__admin/tasks/drain") return this.handleDrain();
    if (path === "/__admin/tasks/list") return this.handleTasksList(request);

    const identity = this.identityOf(request);

    // The same test the Worker applies at /live (case-insensitive), so a socket the Worker
    // forwarded is never mistaken here for an RPC call.
    if (isWebSocketUpgrade(request)) {
      // A D1 deployment keeps its data, and its users, in D1, so a socket here would be a
      // second store nobody runs: its own empty users table, handlers callable over `call`
      // frames. The Worker refuses /live there already; this holds even if a future route
      // forgets to.
      if (this.env.PRAMEN_STORE === "d1") return new Response("pramen: live queries are not available on the D1 store", { status: 404 });
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server); // hibernatable
      this.setAttachment(server, { identity, tenant: this.tenant, partition: this.partition });
      this.subsBySocket.set(server, []);
      return new Response(null, { status: 101, webSocket: client });
    }

    const name = new URL(request.url).pathname.replace(/^\/rpc\//, "");
    // The RPC body is JSON, so parse it into the domain type once, here at the boundary.
    let input: JsonValue = null;
    if (request.method === "POST") {
      input = ((await request.json().catch(() => null)) ?? null) as JsonValue;
    }

    try {
      const { result, kind, touched, enqueued } = await dispatch(
        this.app.handlers,
        this.app.schema,
        this.driver,
        this.kv,
        this.filesFor(this.tenant),
        this.envBag,
        this.ctxFor(identity),
        name,
        input,
      );
      // Arm the drain BEFORE broadcasting so enqueued tasks are always scheduled even
      // if broadcast has trouble (broadcast is best-effort and never throws: a failed
      // push must not 500 a COMMITTED write nor skip the alarm).
      if (enqueued > 0) await this.armDrain();
      if (kind === "mutation" && touched.length > 0) await this.broadcast(touched);
      return Response.json({ ok: true, result });
    } catch (err) {
      const { status, body } = toResponse(err);
      return Response.json(body, { status });
    }
  }

  /** Arm the drain alarm soon after a mutation enqueued task(s). A near-future time batches
   * a burst of enqueues into one drain. setAlarm REPLACES the pending alarm, so an earlier
   * pending one is kept: overwriting it unconditionally made this a trailing debounce with
   * no maximum wait, and a steady stream of enqueuing requests under 50 ms apart (anonymous
   * magic-link requests will do) pushed the tenant's only automatic drain back forever. A
   * later pending alarm (a backed-off retry) is pulled in, since new work is due now. */
  private async armDrain(): Promise<void> {
    const at = Date.now() + 50;
    const pending = await this.ctx.storage.getAlarm();
    if (pending != null && pending <= at) return;
    await this.ctx.storage.setAlarm(at);
  }

  /** A privileged, system-scoped context for running task handlers (outside a request).
   * Task handlers get full db access + env (e.g. ctx.env.EMAIL) + their own ctx.tasks.
   * Returns the `db` alongside the ctx so the drainer can broadcast the tables the task
   * handlers touched (live queries would otherwise go stale after deferred/trigger work). */
  private taskCtx(): { ctx: HandlerContext; db: Db } {
    const identity: Identity = { roles: ["admin"] };
    const db = new Db(
      this.driver,
      { acl: this.acl, identity, system: true, schema: this.app.schema, partition: this.partition, suppressTriggers: true },
      this.app.schema,
    );
    const ctx: HandlerContext = {
      db,
      kv: this.kv,
      files: this.filesFor(this.tenant),
      env: this.envBag,
      identity,
      tenant: this.tenant,
      store: "do",
      tasks: tasksFacade(this.driver),
      mail: createMail(this.envBag, this.kv),
      queue: createQueue(this.envBag),
    };
    return { ctx, db };
  }

  /** Restore (tenant, partition) on a cold wake (e.g. an alarm with no request) so the
   * task context is scoped correctly. No-op once loaded/persisted this instance. */
  private async loadIdentity(): Promise<void> {
    if (this.identityLoaded) return;
    // _pramen_meta exists: an alarm only fires after a fetch armed it, and that fetch
    // ran the boot migration which creates the table.
    const rows = (await this.driver.exec(
      `SELECT key, value FROM _pramen_meta WHERE key IN ('_pramen_tenant', '_pramen_partition')`,
      [],
    )) as { key: string; value: string }[];
    for (const r of rows) {
      if (r.key === "_pramen_tenant" && r.value) this.tenant = r.value;
      if (r.key === "_pramen_partition" && r.value) this.partition = r.value;
    }
    this.identityLoaded = true;
  }

  /** Drain due tasks. Called by the alarm (DO path) and the /__admin/tasks/drain route
   * (manual / cron). Returns the drain stats incl. `nextRunAt` for rescheduling, plus
   * the union of tables the drained task handlers touched (for a post-commit broadcast). */
  private async drainTasks(): Promise<{ result: Awaited<ReturnType<typeof drainOutbox>>; touched: string[] }> {
    await ensureOutbox(this.driver); // idempotent: the table may predate this instance (cold alarm)
    const { ctx, db } = this.taskCtx();
    const result = await drainOutbox(this.driver, bindTasks(this.app.tasks, ctx), Date.now());
    return { result, touched: [...db.touched] };
  }

  override async alarm(): Promise<void> {
    await this.loadIdentity(); // cold wake: restore tenant/partition before building taskCtx
    // A post-deploy cold alarm may run against the old schema, so reconcile it first, or a
    // task handler writing a new column dead-letters. loadIdentity() restored the partition.
    await this.ensureMigrated();
    const { result, touched } = await this.drainTasks();
    // Deferred/triggered writes are invisible to live queries unless we broadcast the
    // tables the task handlers touched (post-commit, since the drain has already committed).
    if (touched.length > 0) await this.broadcast(touched);
    // Reschedule to the NEXT task's due time (a backed-off retry, or the next batch if
    // the drain hit its limit) so a failed task can't stall waiting for a new enqueue.
    if (result.nextRunAt != null) await this.ctx.storage.setAlarm(Math.max(result.nextRunAt, Date.now() + 250));
  }

  private async handleDrain(): Promise<Response> {
    await this.loadIdentity();
    const { result, touched } = await this.drainTasks();
    if (touched.length > 0) await this.broadcast(touched);
    // Keep the alarm honest even when drained manually: ensure a backed-off retry wakes.
    if (result.nextRunAt != null) await this.ctx.storage.setAlarm(Math.max(result.nextRunAt, Date.now() + 250));
    return Response.json({ ok: true, result });
  }

  private async handleTasksList(request: Request): Promise<Response> {
    await ensureOutbox(this.driver);
    const url = new URL(request.url);
    const status = url.searchParams.get("status") ?? undefined;
    const limit = Number(url.searchParams.get("limit")) || undefined;
    return Response.json({ ok: true, result: await listTasks(this.driver, { status, limit }) });
  }

  // --- Hibernatable WebSocket handlers ---

  /** Frames from ONE socket are handled strictly in arrival order. The DO's input gate
   * only holds while it awaits its own storage: an await on KV (the per-frame revocation
   * check) or on a handler's `fetch` lets the next frame start, so a `subscribe` followed
   * at once by its `unsubscribe` could run the unsubscribe first and leave a subscription
   * nobody holds, re-running and pushing on every write. Different sockets still overlap. */
  override webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const run = (this.frameTail.get(ws) ?? Promise.resolve()).then(() => this.handleFrame(ws, raw));
    this.frameTail.set(ws, run.catch(() => {}));
    return run;
  }

  private async handleFrame(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let msg: ClientMsg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return this.send(ws, { type: "error", id: "", error: "invalid JSON" });
    }

    // A hibernated DO can be reconstructed and routed here WITHOUT fetch() running
    // again, so the boot migration may not have run on this fresh instance. Adopt this
    // socket's (tenant, partition), fixed at connect time, survives via the attachment
    //, and ensure the schema is migrated before any handler/ctx.db work. Idempotent
    // (the `migrated` flag), so a no-op after the first call.
    const att = this.getAttachment(ws);
    this.tenant = att.tenant;
    this.partition = att.partition;

    // The token was verified ONCE at upgrade; a live/hibernating socket can outlive its
    // TTL. Re-check `exp` per message so an expired session can't keep calling/subscribing
    // (role changes only bite on reconnect, which this forces). Fail the frame and close
    // 4401 so the client re-auths. Synthetic identities carry no exp.
    if (this.isExpired(att.identity)) return this.rejectUnauthorized(ws, msg.id, "session expired");
    // Hard revocation too (denylist, or a not-before newer than the token's iat), against
    // the same KV the Worker reads. Waiting for a reconnect is not enough: the revoked
    // client is the one that decides when to reconnect, and an exp-less token never
    // forces one.
    if (await isIdentityRevoked(this.kv, att.identity)) return this.rejectUnauthorized(ws, msg.id, "session revoked");

    // A woken socket whose subscriptions the map lost cannot be repaired one frame at a
    // time: every id an `unsubscribe` or a re-`subscribe` names refers to a subscription
    // this instance has never seen, and letting one through would repopulate the map,
    // making the socket look healthy while the rest of its subscriptions stay zombies.
    // Close it instead and let the client replay the whole set. A one-shot `call`
    // depends on none of that, so it is answered normally.
    if (msg.type !== "call" && att.subscribed && !this.subsBySocket.has(ws)) {
      try {
        ws.close(WS_CLOSE_RESUBSCRIBE, "resubscribe");
      } catch {
        /* already closing */
      }
      return;
    }

    await this.ensureMigrated();

    switch (msg.type) {
      case "subscribe":
        return this.onSubscribe(ws, msg.id, msg.name, msg.input ?? null);
      case "unsubscribe":
        this.setSubs(ws, this.getSubs(ws).filter((s) => s.id !== msg.id));
        return;
      case "call":
        return this.onCall(ws, msg.id, msg.name, msg.input ?? null);
      default:
        return this.send(ws, { type: "error", id: "", error: "unknown message type" });
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.subsBySocket.delete(ws); // release the in-memory subscription list for this socket
    ws.close();
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error("pramen: websocket error", error);
    try {
      ws.close(1011, "error");
    } catch {
      /* already closing */
    }
  }

  // --- live-query internals ---

  private async onSubscribe(ws: WebSocket, id: string, name: string, input: JsonValue): Promise<void> {
    const att = this.getAttachment(ws);
    const subs = this.getSubs(ws);
    try {
      const replacing = subs.some((s) => s.id === id);
      if (!replacing && subs.length >= MAX_SUBSCRIPTIONS) {
        return this.send(ws, toWsError(id, new BadRequest("subscription limit reached")));
      }
      const { result, kind, touched } = await dispatch(this.app.handlers, this.app.schema, this.driver, this.kv, this.filesFor(att.tenant), this.envBag, this.ctxFor(att.identity, att.partition), name, input);
      if (kind !== "query") {
        return this.send(ws, toWsError(id, new BadRequest(`${name} is not a query`)));
      }
      const next = subs.filter((s) => s.id !== id);
      next.push({ id, name, input, tables: touched, digest: digest(result) });
      this.setSubs(ws, next);
      this.send(ws, { type: "data", id, result });
    } catch (err) {
      this.send(ws, toWsError(id, err));
    }
  }

  private async onCall(ws: WebSocket, id: string, name: string, input: JsonValue): Promise<void> {
    const att = this.getAttachment(ws);
    let outcome: Awaited<ReturnType<typeof dispatch>>;
    try {
      outcome = await dispatch(this.app.handlers, this.app.schema, this.driver, this.kv, this.filesFor(att.tenant), this.envBag, this.ctxFor(att.identity, att.partition), name, input);
    } catch (err) {
      return this.send(ws, toWsError(id, err));
    }
    // The mutation is committed, so send its result FIRST, then run post-commit
    // side-effects that must never turn a committed write into a spurious error frame:
    // arm the drain (independent of broadcast), then broadcast (best-effort, never throws).
    const { result, kind, touched, enqueued } = outcome;
    this.send(ws, { type: "result", id, result });
    if (enqueued > 0) await this.armDrain();
    if (kind === "mutation" && touched.length > 0) await this.broadcast(touched);
  }

  // Re-run every subscription whose read-set intersects the written tables, each
  // under its own socket's identity, and push only when its result changed. Best-effort:
  // a failure for one subscription or socket is logged and skipped. It must NEVER throw,
  // because it runs after a mutation has committed (a throw here would 500 that write).
  private async broadcast(touched: string[]): Promise<void> {
    const written = new Set(touched);
    // First the sockets this write is relevant to, from memory alone: a socket none of
    // whose subscriptions read a written table costs nothing here, not even a KV read.
    // Expired and hibernation-orphaned sockets are closed on the way (both cheap to tell).
    const targets: { ws: WebSocket; att: SocketAttachment; subs: Subscription[] }[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const att = this.getAttachment(ws);
        if (this.isExpired(att.identity)) {
          this.closeSocket(ws, WS_CLOSE_UNAUTHORIZED, "session expired");
          continue;
        }
        const subs = this.subsFor(ws, att);
        // Lost to hibernation. Closing is the fix, not a fallback: the client replays
        // every subscription on `open`, and re-running them there returns the state this
        // broadcast was carrying anyway. Pushing on would push to nobody.
        if (subs === null) {
          this.closeSocket(ws, WS_CLOSE_RESUBSCRIBE, "resubscribe");
          continue;
        }
        if (subs.some((sub) => sub.tables.some((t) => written.has(t)))) targets.push({ ws, att, subs });
      } catch (err) {
        // A bad socket must not stop the loop over the others.
        console.error("pramen: broadcast to a socket failed", err);
      }
    }
    if (targets.length === 0) return;

    // A socket revoked while connected must not receive this push: close it 4401 instead.
    // One lookup per (user, iat, jti), all in parallel. A socket that is revoked but not
    // targeted keeps no data flowing and is closed by its next frame or relevant push.
    // A failed lookup skips that socket for this push (fail closed) and is logged.
    const lookups = new Map<string, Promise<boolean | "error">>();
    // `jti` is part of the key: two sessions of one user minted in the same second share
    // (user, iat), and signing one out must not close (or spare) the other.
    const keyOf = (identity: Identity | null) => JSON.stringify([identity?.userId ?? null, identity?.iat ?? null, identity?.jti ?? null]);
    for (const { att } of targets) {
      const key = keyOf(att.identity);
      if (!lookups.has(key)) {
        lookups.set(
          key,
          isIdentityRevoked(this.kv, att.identity).catch((err) => {
            console.error("pramen: revocation lookup failed during broadcast", err);
            return "error" as const;
          }),
        );
      }
    }
    const verdict = new Map<string, boolean | "error">();
    await Promise.all([...lookups].map(async ([key, p]) => verdict.set(key, await p)));

    for (const { ws, att, subs } of targets) {
      try {
        const revoked = verdict.get(keyOf(att.identity));
        if (revoked === "error") continue;
        if (revoked) {
          this.closeSocket(ws, WS_CLOSE_UNAUTHORIZED, "session revoked");
          continue;
        }
        let dirty = false;
        for (const sub of subs) {
          if (!sub.tables.some((t) => written.has(t))) continue;
          try {
            const { result } = await dispatch(this.app.handlers, this.app.schema, this.driver, this.kv, this.filesFor(att.tenant), this.envBag, this.ctxFor(att.identity, att.partition), sub.name, sub.input);
            const next = digest(result);
            if (next === sub.digest) continue; // result unchanged for this subscription
            sub.digest = next;
            dirty = true;
            this.send(ws, { type: "data", id: sub.id, result });
          } catch (err) {
            // One subscription failing (re-dispatch error, or a send to a dead socket)
            // must not abort the other subs: surface it to that sub, swallow otherwise.
            try {
              this.send(ws, toWsError(sub.id, err));
            } catch {
              /* socket already gone */
            }
          }
        }
        if (dirty) this.setSubs(ws, subs);
      } catch (err) {
        console.error("pramen: broadcast to a socket failed", err);
      }
    }
  }

  /** Close `ws` and forget its subscriptions; a socket already closing is fine. */
  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      /* already closing */
    }
    this.subsBySocket.delete(ws);
  }

  // --- helpers ---

  // A DO addressed by idFromName(tenant) doesn't know its own name; the Worker
  // forwards it. On the first touch ever (guarded by a persisted meta flag), the
  // tenant records itself in the registry KV so it stays discoverable. Exactly
  // one KV write per tenant across its whole lifetime.
  private async ensureRegistered(request: Request): Promise<void> {
    if (this.registered) return;
    const name = request.headers.get("x-pramen-tenant");
    if (!name) return;

    const seen = await this.driver.exec(`SELECT 1 FROM _pramen_meta WHERE key = 'registered'`, []);
    if (seen.length > 0) {
      this.registered = true;
      return;
    }
    // Record under this DO's real (tenant, partition): the default partition keeps the
    // bare `tenant:<name>` key (backward-compat), a non-default one is `tenant:<name>:<p>`.
    await this.env.KV.put(registryKey(name, this.partition), JSON.stringify({ firstSeen: Date.now() }));
    await this.driver.exec(`INSERT OR REPLACE INTO _pramen_meta (key, value) VALUES ('registered', ?)`, [name]);
    this.registered = true;
  }

  // Point-in-time recovery (admin-gated at the Worker). Arms a restore to the
  // given time and returns the `undo` bookmark (the point just before recovery,
  // so the operation is reversible). We intentionally do NOT call ctx.abort()
  // here, so this response can return the undo bookmark: the restore completes
  // when the DO next restarts. PITR is unavailable in local dev (no change-log).
  private async handleRecover(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as { timestamp?: unknown };
    const ts = typeof body.timestamp === "number" ? body.timestamp : Date.parse(String(body.timestamp));
    if (!Number.isFinite(ts)) {
      return Response.json({ ok: false, error: "invalid timestamp", code: "bad_request" }, { status: 400 });
    }

    const storage = this.ctx.storage as unknown as {
      getBookmarkForTime?: (t: number) => Promise<string>;
      onNextSessionRestoreBookmark?: (b: string) => Promise<string>;
    };

    try {
      const bookmark = await storage.getBookmarkForTime!(ts);
      const undo = await storage.onNextSessionRestoreBookmark!(bookmark);
      return Response.json({ ok: true, result: { restoredTo: ts, bookmark, undo, applied: false } });
    } catch (err) {
      // PITR is a platform feature, unavailable in local dev, and it can otherwise
      // fail operationally. Report 501 (not a generic 500); log the real reason.
      console.error("pramen: recovery unavailable", err);
      return Response.json(
        { ok: false, error: "point-in-time recovery is unavailable in this environment", code: "unavailable" },
        { status: 501 },
      );
    }
  }

  // Introspection: this tenant's applied schema hash + table/column shape (admin-gated
  // at the Worker). Powers the CLI's `schema status`. Both are read from _pramen_meta
  // (written by migrate on boot), NOT a request-time `PRAGMA`/introspection: once the
  // DO-storage alarm API has run in this object, workerd's SQLite authorizer rejects
  // PRAGMA (SQLITE_AUTH), so the outbox's alarm would otherwise break this endpoint.
  private async handleSchema(): Promise<Response> {
    const hashKey = `schema_hash:${this.partition}`;
    const tablesKey = `schema_tables:${this.partition}`;
    const rows = (await this.driver.exec(`SELECT key, value FROM _pramen_meta WHERE key IN (?, ?)`, [
      hashKey,
      tablesKey,
    ])) as { key: string; value: string }[];
    const byKey = new Map(rows.map((r) => [r.key, r.value]));
    const tables = byKey.has(tablesKey) ? (JSON.parse(byKey.get(tablesKey)!) as Record<string, string[]>) : {};
    return Response.json({ ok: true, result: { hash: byKey.get(hashKey) ?? null, tables } });
  }

  // Introspection: which data migrations this partition has applied (admin-gated at the
  // Worker). Powers the CLI's `migrations status`, the fleet-wide "is it safe to prune this
  // id yet?" answer, which nothing else can give: a tenant nobody has touched since the
  // migration shipped is still unmigrated, and the schema hash says nothing about backfills.
  // Ensure the ledger exists first so a DO that has never applied one answers with [] rather
  // than a missing-table error.
  private async handleMigrations(): Promise<Response> {
    // Strictly read-only, and NOT ensureMigrationsTable(). A DO that has never applied a
    // migration has no ledger table, and CREATE-ing one here would make the probe a write
    // (and would boot an otherwise-untouched tenant's store just to answer a question about
    // it). An absent table is simply "none applied".
    const rows = await appliedMigrations(this.driver, this.partition).catch(() => []);
    return Response.json({
      ok: true,
      result: { partition: this.partition, applied: rows.map((r) => ({ id: r.id, appliedAt: r.appliedAt })) },
    });
  }

  // Generic admin data ops (admin-gated at the Worker). Runs through a SYSTEM-mode
  // Db, so ACL is bypassed (admin can browse/edit any row of any table) while the
  // json/fileRef codec, transactions, and live-query broadcast still apply.
  private async handleAdminData(request: Request): Promise<Response> {
    const b = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const table = typeof b.table === "string" ? b.table : "";
    const op = typeof b.op === "string" ? b.op : "";
    if (!table || !(table in this.app.schema)) {
      return Response.json({ ok: false, error: "unknown table", code: "bad_request" }, { status: 400 });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = new Db(this.driver, { acl: this.acl, identity: null, system: true, partition: this.partition }, this.app.schema) as any;
    try {
      let result: unknown;
      let mutated = false;
      switch (op) {
        case "list":
          result = await db.find({ from: table, where: b.where, orderBy: b.orderBy, limit: b.limit, offset: b.offset });
          break;
        case "count":
          result = await db.count({ from: table, where: b.where });
          break;
        case "get":
          // Resolve the PK from the schema: a custom-PK table (e.g. auth_users keyed on
          // `username`) has no `id` column, so a hardcoded `{ id }` would 500.
          result = (await db.find({ from: table, where: { [db.pkOf(table)]: b.id }, limit: 1 }))[0] ?? null;
          break;
        case "create":
          result = await this.driver.transaction(() => db.insert(table, b.values));
          mutated = true;
          break;
        case "update":
          result = (await this.driver.transaction(() => db.update(table, b.id, b.patch))) ?? null;
          mutated = true;
          break;
        case "delete":
          result = await this.driver.transaction(() => db.delete(table, b.id));
          mutated = true;
          break;
        default:
          return Response.json({ ok: false, error: `unknown op: ${op}`, code: "bad_request" }, { status: 400 });
      }
      // Admin-data writes fire triggers too, so arm the drain if any task was enqueued
      // (independent of broadcast), then broadcast the touched tables to live queries.
      if (mutated && db.taskEnqueues > 0) await this.armDrain();
      if (mutated && db.touched.size > 0) await this.broadcast([...db.touched]);
      return Response.json({ ok: true, result });
    } catch (err) {
      const { status, body } = toResponse(err);
      return Response.json(body, { status });
    }
  }

  private ctxFor(identity: Identity | null, partition: string = this.partition): AclContext {
    // Carry the schema so any consumer of this context (not just Db) can compile
    // relation-aware `where` rules into subqueries, and the active partition so Db's
    // table-access guard rejects any table outside this DO's partition.
    return { acl: this.acl, identity, schema: this.app.schema, partition, tenant: this.tenant };
  }

  // The DO env (bindings + vars + secrets) handed to handlers as ctx.env. Loosely
  // typed at the boundary so handlers can read any var/secret without a DoEnv cast.
  private widenedEnv: EnvBag | null = null;
  private get envBag(): EnvBag {
    // `this.env` is fixed for the DO's lifetime, so widen it once. This getter is read
    // inside the per-subscription live-query loop, where a copy per read would allocate
    // one whole binding bag per subscription on every write.
    return (this.widenedEnv ??= { ...this.env });
  }

  // One Files facade per DO (a DO serves one tenant). Backed by the R2 binding;
  // signing uses FILES_SECRET. Handlers mint signed urls; the bytes never enter here.
  private filesFor(tenant: string): Files {
    if (!this.files) {
      const secret = this.env.FILES_SECRET || this.env.AUTH_SECRET || "";
      this.files = createFiles({ tenant, secret, adapter: new R2Adapter(this.env.FILES) });
    }
    return this.files;
  }

  private identityOf(request: Request): Identity | null {
    const raw = request.headers.get("x-pramen-identity");
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Identity;
    } catch {
      return null;
    }
  }

  /** Has this socket's token expired? `exp` (epoch seconds) rides the socket attachment
   * from the upgrade-time identity. A synthetic / non-expiring identity has no `exp` and is
   * never expired, so callPrivileged and admin sockets keep working. */
  private isExpired(identity: Identity | null): boolean {
    const exp = identity?.exp;
    return typeof exp === "number" && Date.now() / 1000 >= exp;
  }

  /** Reject a message from an expired or revoked socket: send the protocol's auth-failure
   * error frame, then close 4401 (the client should re-authenticate and reconnect). */
  private rejectUnauthorized(ws: WebSocket, id: string, reason: "session expired" | "session revoked"): void {
    this.send(ws, toWsError(id, new Unauthorized(reason)));
    try {
      ws.close(WS_CLOSE_UNAUTHORIZED, reason);
    } catch {
      /* already closing */
    }
    this.subsBySocket.delete(ws);
  }

  /** The durable per-socket auth/routing state (identity + tenant + partition), read
   * from the WS attachment. Survives hibernation; kept tiny to stay under workerd's cap. */
  private getAttachment(ws: WebSocket): SocketAttachment {
    return (
      (ws.deserializeAttachment() as SocketAttachment | null) ?? {
        identity: null,
        tenant: this.tenant,
        partition: this.partition,
      }
    );
  }

  private setAttachment(ws: WebSocket, att: SocketAttachment): void {
    ws.serializeAttachment(att);
  }

  /** This socket's live subscriptions from the in-memory map (see `subsBySocket`). A
   * hibernated/woken socket has no entry → no active subscriptions until the client
   * replays them on reconnect. */
  private getSubs(ws: WebSocket): Subscription[] {
    return this.subsBySocket.get(ws) ?? [];
  }

  private setSubs(ws: WebSocket, subs: Subscription[]): void {
    this.subsBySocket.set(ws, subs);
    // Keep the durable marker in step, and only when it actually flips: an attachment
    // write per subscription update would be churn for nothing.
    const att = this.getAttachment(ws);
    const subscribed = subs.length > 0;
    if ((att.subscribed ?? false) !== subscribed) this.setAttachment(ws, { ...att, subscribed });
  }

  /** This socket's subscriptions, or `null` if they were lost to hibernation.
   *
   * The two states the in-memory map cannot tell apart: a socket that has subscribed to
   * nothing, and a socket whose subscriptions the map lost. Both read as an empty list;
   * only the first is harmless. The attachment's `subscribed` bit is what survives
   * hibernation, so it is what separates them. */
  private subsFor(ws: WebSocket, att: SocketAttachment): Subscription[] | null {
    const subs = this.subsBySocket.get(ws);
    // An ABSENT entry is the signal, not an empty one: the upgrade seeds every socket
    // with `[]`, so "no entry" can only mean this instance never saw this socket: it
    // was accepted by an instance that has since been evicted.
    if (subs) return subs;
    return att.subscribed ? null : [];
  }

  private send(ws: WebSocket, msg: ServerMsg): void {
    ws.send(JSON.stringify(msg));
  }
}

/** Produce the concrete, app-bound Durable Object class. A DO is constructed by the
 * platform with just (ctx, env), so the app is closed over here. Re-export the
 * result from your Worker entry under the class name wrangler expects ("PramenDO"). */
export function pramenDO(app: PramenApp): typeof PramenDOBase {
  return class PramenDO extends PramenDOBase {
    constructor(ctx: DurableObjectState, env: DoEnv) {
      super(ctx, env, app);
    }
  };
}
