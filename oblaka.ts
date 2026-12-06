// oblaka IaC: the source of truth for pramen's Cloudflare topology.
//
//   bun run config            generate wrangler.jsonc from this file (local)
//   bun run deploy            provision resources (oblaka --remote --env production) + ship code (wrangler deploy)
//
// The env must reach OBLAKA, not wrangler: oblaka falls back to `local` when it is given
// neither `--env` nor `CLOUDFLARE_ENV`, even with `--remote`, and the local block below
// carries a published AUTH_SECRET and the dev-account seed. `bun run deploy --env x`
// appends `--env x` to the LAST command of the `&&` chain only (wrangler), so the deploy
// script names the env itself, and this file refuses to render `local` for `--remote`.
//
// `oblaka oblaka.ts` (no --remote) writes wrangler.jsonc into this dir, which
// `wrangler dev`/`wrangler deploy` then consume. `--remote` provisions the Worker
// + Durable Object (and the SQLite DO migration) on Cloudflare; it uploads only a
// placeholder module, so `wrangler deploy` does the actual code bundle + upload.

import { define, D1Database, DurableObject, EmailService, KVNamespace, Queue, R2Bucket, Worker } from "oblaka-iac";

// One name to namespace every resource this project owns. Cloudflare resource
// names are account-global, so set a unique PROJECT per app and all its resources
// (Worker, DO, KV) get distinct names, so many pramen projects coexist in one account.
const PROJECT = "pramen";

export default define(({ env }) => {
  // Fail the deploy rather than ship the local block. Checked against oblaka's own argv:
  // `--remote` is what makes this a deploy, and no var can say otherwise.
  const argv = (globalThis as { process?: { argv?: string[] } }).process?.argv ?? [];
  if (env === "local" && argv.includes("--remote")) {
    throw new Error(
      "oblaka.ts: refusing to render the LOCAL env for a --remote deploy (it carries a published AUTH_SECRET and the " +
        "dev-account seed). Pass --env <name> to oblaka itself, or set CLOUDFLARE_ENV.",
    );
  }
  // AUTH_SECRET: a dev value locally; in real envs set it as a secret with
  // `wrangler secret put AUTH_SECRET` (a secret overrides this var at runtime). Run it
  // AFTER `bun run deploy`: oblaka names the remote script `${env}-${PROJECT}` and writes
  // that name into wrangler.jsonc, which is the script `wrangler secret put` then targets.
  const vars =
    env === "local"
      ? {
          AUTH_SECRET: "dev-secret-change-me",
          FILES_SECRET: "dev-files-secret-change-me",
          // Opt-in JWT claim validation (default OFF, unset). Uncomment to tighten what
          // the verifier accepts: reject tokens with no `exp`, and/or pin `aud`/`iss`.
          // AUTH_REQUIRE_EXP: "true",
          // AUTH_AUDIENCE: "pramen",
          // AUTH_ISSUER: "https://issuer.example.com",
          CORS_ORIGINS: "*",
          // AUTH_COOKIE (opt-in cookie transport for /rpc and /live) is deliberately NOT set
          // here: on plain-http localhost the cookie is named `pramen` (no `__Host-`) and browsers
          // do not scope cookies by port, so another localhost app's `pramen` cookie would be
          // refused (401) and then CLEARED by this dev server, signing that app out. The e2e run
          // passes it (`--var AUTH_COOKIE:__Host-pramen`); set it in `.dev.vars` to try it by hand.
          // Local dev applies destructive migrations freely; production must opt in.
          PRAMEN_ALLOW_DESTRUCTIVE: "true",
          // The D1 store is a single shared DB with no tenant column (a proof-of-concept
          // read-scale path), so it commingles tenants. It fails closed for any non-`main`
          // tenant unless this is set. The e2e D1 suite runs on a dedicated tenant, so opt
          // in locally; a real multi-tenant deployment must add a tenant column / per-tenant
          // DB before enabling this.
          PRAMEN_D1_ALLOW_MULTITENANT: "true",
          // Let a request pick its store with `x-pramen-store: d1|do` (the e2e D1 suite and
          // the docs' curl examples do). LOCAL ONLY: each store has its own users table, so a
          // caller who can pick the store can present one store's session to the other. A
          // deployment selects the store with PRAMEN_STORE, never per request.
          PRAMEN_STORE_HEADER: "allow",
          // Where the magic-link lands in your frontend (the example builds
          // `${APP_URL}/auth?token=…`). MAIL_FROM is intentionally unset locally;
          // MAIL_CAPTURE opts ctx.mail into the dev inbox (capture to KV) instead of
          // sending. Without MAIL_CAPTURE and MAIL_FROM, ctx.mail FAILS CLOSED (a send
          // throws), so a misconfigured prod can't silently stash emails in KV.
          APP_URL: "http://localhost:8787",
          MAIL_CAPTURE: "true",
          // Seed the demo account `pramen@local` (see `devUserBootstrap` in example/app.ts),
          // so `bun run dev` + the sign-in page lead somewhere on a fresh store. LOCAL ONLY,
          // twice over: the seed is registered only by the LOCAL entry (`main` below), so the
          // deployed bundle never runs it, and it is also gated on this flag.
          PRAMEN_DEV_SEED: "true",
        }
      : {
          // Production email (ctx.mail): set MAIL_FROM to an address on a domain
          // onboarded to Cloudflare Email Sending (`wrangler email sending enable
          // yourdomain.com`); with the EMAIL binding below + MAIL_FROM, ctx.mail sends
          // for real, with no API keys. APP_URL is your frontend origin (magic-link).
          // MAIL_FROM: "login@yourdomain.com",
          // MAIL_FROM_NAME: "Acme",
          // APP_URL: "https://app.yourdomain.com",
        };

  return new Worker({
    dir: ".",
    name: PROJECT,
    // The local env runs the dev entry, which adds the dev-account seed to the app. Every
    // other env runs the plain entry, so a known credential is not even in the deployed code.
    main: env === "local" ? "./example/dev-worker.ts" : "./example/worker.ts",
    compatibility_date: "2026-06-18",
    compatibility_flags: ["nodejs_compat"],
    observability: { enabled: true },
    // Cron Trigger → createPramen().scheduled, which drains the D1-store task outbox.
    // REQUIRED for the D1 store with deferred tasks (the DO store self-drains via an
    // alarm and needs no cron). Every minute here; widen for production as needed. In
    // local `wrangler dev` this also enables the `/cdn-cgi/handler/scheduled` test hook.
    triggers: { crons: ["* * * * *"] },
    bindings: {
      // The DO is the database. oblaka emits the binding + the SQLite migration
      // (new_sqlite_classes: ["PramenDO"]) into wrangler.jsonc automatically.
      PRAMEN: new DurableObject({ name: `${PROJECT}-store`, className: "PramenDO" }),
      // One KV namespace per project. Holds the tenant registry (`tenant:` keys)
      // and handler-facing ctx.kv data (`app:` keys); see packages/server/src/runtime/kv.ts.
      KV: new KVNamespace({ name: `${PROJECT}-kv` }),
      // D1 database for the "Worker + D1 (no DO)" path: the same engine over D1,
      // selected by PRAMEN_STORE=d1 (or, locally, the `x-pramen-store: d1` header). The DO
      // remains the write path.
      DB: new D1Database({ name: `${PROJECT}-d1` }),
      // R2 bucket backing file storage: `fileRef` columns + ctx.files + the Worker
      // /files/* upload/download route. Bytes live here; the DB holds only metadata.
      FILES: new R2Bucket({ name: `${PROJECT}-files` }),
      // Cloudflare Email Sending: the transactional-email binding (no API keys).
      // Used by @pramen/auth's magic-link demo (ctx.env.EMAIL.send(...)). The `from`
      // domain must be onboarded: `wrangler email sending enable yourdomain.com`.
      EMAIL: new EmailService(),
      // Cloudflare Queues: a native message queue for ctx.queue. `binding: "both"` makes
      // this Worker BOTH the producer (env.JOBS, used by ctx.queue.send("JOBS", …)) AND
      // the consumer (createPramen().queue routes the batch to app.queues["pramen-jobs"]).
      // `ctx.queue` is decoupled, high-throughput fan-out, distinct from ctx.tasks (the
      // transactional outbox). Tune batching/retry here; add `deadLetterQueue` for a DLQ.
      JOBS: new Queue({
        name: `${PROJECT}-jobs`,
        binding: "both",
        consumer: { maxBatchSize: 10, maxBatchTimeout: 1, maxRetries: 3 },
      }),
    },
    vars,
  });
});
