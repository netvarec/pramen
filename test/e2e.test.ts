// End-to-end suite. Generates wrangler.jsonc from oblaka, boots one wrangler-dev
// server against fresh local state, and runs every suite against it (each on its
// own tenant). Run with `bun test`.

import { afterAll, beforeAll, describe, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { runAcl } from "./suites/acl";
import { runCellAcl } from "./suites/cell-acl";
import { runAnalytics } from "./suites/analytics";
import { runCms } from "./suites/cms";
import { runD1 } from "./suites/d1";
import { runFiles } from "./suites/files";
import { runExtras } from "./suites/extras";
import { runAdmin } from "./suites/admin";
import { runAuth } from "./suites/auth";
import { runMagicLink } from "./suites/magic-link";
import { runAuthEmail } from "./suites/auth-email";
import { runUserManagement } from "./suites/user-management";
import { runRevocation } from "./suites/auth-revocation";
import { runLegacyHash } from "./suites/auth-legacy-hash";
import { runLoginBy } from "./suites/auth-login-by";
import { runTasks } from "./suites/tasks";
import { runQueue } from "./suites/queue";
import { runRelWhere } from "./suites/relwhere";
import { runResolver } from "./suites/resolver";
import { runRelation } from "./suites/relation";
import { runLive } from "./suites/live";
import { runLiveHibernation } from "./suites/live-hibernation";
import { runQuery } from "./suites/query";
import { runPagination } from "./suites/pagination";
import { runAggregate } from "./suites/aggregate";
import { runAclOperators } from "./suites/acl-operators";
import { runRegistry } from "./suites/registry";
import { runRecovery } from "./suites/recovery";
import { runKv } from "./suites/kv";
import { runClient } from "./suites/client";
import { runHardening } from "./suites/hardening";
import { runUuid } from "./suites/uuid";
import { runPartitions } from "./suites/partitions";
import { runMigrations } from "./suites/migrations";

const ROOT = join(import.meta.dir, "..");
const PORT = 8788;
const BASE = `http://localhost:${PORT}`;
const WS = `ws://localhost:${PORT}/live`;

let server: ReturnType<typeof Bun.spawn> | undefined;

async function waitForReady(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(BASE, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev did not become ready in time");
}

beforeAll(async () => {
  // Generate wrangler.jsonc from the oblaka source of truth.
  Bun.spawnSync(["bunx", "oblaka", "oblaka.ts"], { cwd: ROOT });
  // Fresh local DO state so suites are deterministic (e.g. resolver "before authoring").
  rmSync(join(ROOT, ".wrangler"), { recursive: true, force: true });

  // PRAMEN_STORE_HEADER=allow: the D1 and CMS suites pick the store per request with
  // `x-pramen-store`, which the Worker ignores unless the operator opts in.
  // AUTH_COOKIE: the live suite exercises the cookie transport (kept out of the shared local
  // env in oblaka.ts, where it would clash with other localhost apps' cookies).
  server = Bun.spawn(["bunx", "wrangler", "dev", "--port", String(PORT), "--var", "PRAMEN_STORE_HEADER:allow", "--var", "AUTH_COOKIE:__Host-pramen"], {
    cwd: ROOT,
    stdout: "ignore",
    stderr: "ignore",
  });
  await waitForReady(60_000);
}, 90_000);

afterAll(() => {
  server?.kill();
});

describe("pramen e2e", () => {
  test("acl + write rules + per-identity live", () => runAcl(BASE, WS), 30_000);
  test("cell-level ACL (per-row field visibility)", () => runCellAcl(BASE), 30_000);
  test("D1-backed store (Worker + D1, no DO)", () => runD1(BASE), 30_000);
  test("file storage (R2 upload/download + signed urls + ACL)", () => runFiles(BASE), 30_000);
  test("extras: json column + ctx.env + CORS", () => runExtras(BASE), 30_000);
  test("admin data API (generic per-tenant CRUD, admin-gated)", () => runAdmin(BASE), 30_000);
  test("@pramen/auth (signup/login issue verifiable tokens)", () => runAuth(BASE), 30_000);
  test("@pramen/auth magic link (passwordless one-time login)", () => runMagicLink(BASE), 30_000);
  test("@pramen/auth password reset + email verification (one-time email tokens)", () => runAuthEmail(BASE), 30_000);
  test("@pramen/auth user management (admin + self, ACL-gated)", () => runUserManagement(BASE), 30_000);
  test("@pramen/auth session refresh + hard revocation (denylist + WS exp)", () => runRevocation(BASE, WS), 30_000);
  test("@pramen/auth imported hash verification + upgrade-on-login", () => runLegacyHash(BASE), 30_000);
  test("@pramen/auth login by email (createAuthHandlers loginBy)", () => runLoginBy(BASE), 30_000);
  test("deferred tasks (transactional outbox + drain)", () => runTasks(BASE), 30_000);
  test("ctx.queue (Cloudflare Queues produce → consume)", () => runQueue(BASE), 30_000);
  test("relation-aware where (belongsTo/hasMany traversal + ACL scoping)", () => runRelWhere(BASE), 30_000);
  test("dynamic resolvers", () => runResolver(BASE), 30_000);
  test("relations + nested ACL", () => runRelation(BASE), 30_000);
  test("query expressiveness (operators, OR/AND, offset)", () => runQuery(BASE), 30_000);
  test("cursor pagination", () => runPagination(BASE), 30_000);
  test("count + aggregates", () => runAggregate(BASE), 30_000);
  test("operators in ACL where rules", () => runAclOperators(BASE), 30_000);
  test("tenant registry", () => runRegistry(BASE), 30_000);
  test("admin recovery endpoint (auth + validation)", () => runRecovery(BASE), 30_000);
  test("ctx.kv (global cross-tenant config)", () => runKv(BASE), 30_000);
  test("@pramen/client (typed RPC + live subscription)", () => runClient(BASE), 30_000);
  test("live queries + row-level invalidation", () => runLive(BASE, WS), 30_000);
  // Slow on purpose: it idles past the DO's hibernation threshold, which is the bug.
  test("live subscriptions survive DO hibernation", () => runLiveHibernation(BASE, WS), 60_000);
  test("hardening: input validation + safe errors", () => runHardening(BASE), 30_000);
  test("uuid field type (generated PK + non-PK, write validation)", () => runUuid(BASE), 30_000);
  test("DO partitions (isolation + per-partition admin/reactivity)", () => runPartitions(BASE, WS), 30_000);
  test("data migrations (app.migrations run on boot + the ledger endpoint)", () => runMigrations(BASE), 30_000);
  test("@pramen/cms (block/page builder: regions, publish, content API)", () => runCms(BASE), 30_000);
  test("@pramen/analytics (beacon, ingest, role gate, rollup, prune)", () => runAnalytics(BASE), 30_000);
});
