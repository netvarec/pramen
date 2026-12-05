// @pramen/server: the authoring entry, with schema, handlers, ACL, files, errors, and
// the substrate seam. A pramen project is just an app.ts (schema + handlers + ACL),
// an oblaka.ts (topology), and a 3-line Worker entry.
//
// The deploy half (createPramen / the Durable Object) lives at "@pramen/server/worker"
// (see worker-entry.ts). It is split off because it imports `cloudflare:workers`,
// which only exists in the Workers runtime; keeping it separate lets the CLI, tests,
// and codegen load an app.ts for its schema without dragging in the DO runtime.

// --- schema authoring ---
export { Entity, defineSchema, renamedFrom, notNull, unique, indexed, hidden, defaultTo, primaryKey, generated, expr, ExprDefault, ISO_NOW_SQL, trigger, partitionOf, DEFAULT_PARTITION } from "./sdk/schema";
// The one-off rewrite that goes with `expr.now()` changing shape. See ./sdk/iso-timestamps.
export { isoTimestampBackfill, timestampColumns, LEGACY_NOW_SQL } from "./sdk/iso-timestamps";
export type { ExtraTimestampColumns, IsoTimestampBackfillOpts } from "./sdk/iso-timestamps";
export type { TriggerDef, TriggerOp } from "./sdk/schema";
export { isValidUuid } from "./sdk/uuid";
export type {
  DefaultValue,
  FieldType,
  FieldDef,
  EntityFields,
  EntityDef,
  SchemaDef,
  RelationDef,
  RelationDefs,
  BelongsToDef,
  HasManyDef,
  ManyToManyDef,
  OneHasOneDef,
  OneHasOneInverseDef,
  OnDelete,
} from "./sdk/schema";

// --- app + handlers ---
export { createApp } from "./sdk/app";
export { query, mutation, authorizeHandler, validateHandlerAuth, validateHandlerTasks } from "./sdk/handlers";
// Canonical JSON (sorted keys): a deterministic text for a `BootstrapFn.fingerprint`. Any length
// is fine, the boot digests it with SHA-256 along with the rest (#100).
export { canonical as fingerprintOf } from "./runtime/digest";
export type { EnvBag, Handler, HandlerContext, HandlerKind, HandlerMap, HandlerOpts, HandlerAuth, Tasks, TaskHandler, AppTaskMap, BootstrapContext, BootstrapFn, MigrationContext, DataMigration } from "./sdk/handlers";

// --- ACL ---
export { $identity, $input, $now, allow, deny, policy, resolve, role, isAllow, isDeny, isResolver, isIdentityMarker, isInputMarker, isNowMarker } from "./sdk/acl";
export type {
  Action,
  Identity,
  IdentityMarker,
  InputMarker,
  NowMarker,
  Policy,
  PolicyRule,
  PolicyRules,
  Role,
  Validator,
  WhereRule,
  ConditionalFields,
  FieldsFn,
  RelationAclRule,
  SetValue,
  ResolverFn,
  ResolverContext,
  ResolverDb,
} from "./sdk/acl";

// --- inference (types only) ---
export type {
  Cell,
  FieldsOf,
  InferInsert,
  InferRow,
  InferUpdate,
  JsonValue,
  JsonObject,
  SqlValue,
  CellValue,
  Row,
  ProjectedRow,
  RelationsOf,
  RelationsResult,
  WhereClause,
  WhereInput,
  WhereOps,
} from "./sdk/infer";

// --- kv (ctx.kv) + session denylist (hard token revocation) ---
export { Kv, denySession, allowSession, isSessionDenied, setSessionNotBefore, isIssuedBeforeNotBefore, revokeSessionToken, isTokenRevoked, isIdentityRevoked, MAX_JTI_LENGTH } from "./runtime/kv";

// --- files ---
export type { FileRef, Files, SignUploadOpts, SignDownloadOpts, HeadResult } from "./sdk/files";
export { R2Adapter, MemoryAdapter, RangeNotSatisfiable, resolveRange, parseRangeHeader, createFiles, handleFileRequest, isActiveType } from "./runtime/storage";

// Signed capability tokens (HMAC-SHA256), the machinery behind signed file urls and
// page-preview links. Exported so an app (or @pramen/cms) can mint its own capability url
// without a second signing implementation.
export { signToken, verifyToken, isUsableSecret, resolveSecret, MIN_TOKEN_SECRET_LEN } from "./runtime/token";
// Verify strategies live on the AUTHORING entry, not `/worker`: they carry no
// `cloudflare:workers` import, and @pramen/auth's OIDC flow verifies a provider's RS256 ID
// token with the same JWKS cache (and its key-rotation handling) the Worker uses.
export { HmacStrategy, JwksStrategy, isSystemRole, SYSTEM_ROLE_PREFIX, type VerifyStrategy, type VerifyOptions } from "./auth";
export type { ExpiringToken } from "./runtime/token";
export type { StorageAdapter, PutResult, GetResult, GetOpts, ByteRange, RangeRequest } from "./runtime/storage";

// --- mail (ctx.mail) ---
export { Mail, CloudflareEmailAdapter, MailgunAdapter, KvMailAdapter, MemoryMailAdapter, UnconfiguredMailAdapter, createMail } from "./runtime/mail";
export type { MailMessage, MailAddress, MailAdapter, SendEmailBinding } from "./runtime/mail";

// --- queue (ctx.queue, Cloudflare Queues) ---
export { Queue, CloudflareQueueAdapter, MemoryQueueAdapter, createQueue, discoverQueueBindings, isQueueProducer } from "./runtime/queue";
export type { QueueAdapter, QueueProducerBinding, QueueSendOptions, QueueSendRequest, QueueBatchOptions, QueueContentType } from "./runtime/queue";
export { routeQueue, dispatchQueueBatch } from "./runtime/queue-consumer";
export type { QueueContext, QueueHandler, QueueMessage, QueueBatch, AppQueueMap } from "./runtime/queue-consumer";

// --- errors ---
export { PramenError, BadRequest, Unauthorized, Forbidden, Conflict } from "./runtime/errors";

// --- substrate seam (advanced: bring your own SQL backend) ---
export { sqliteDialect, postgresDialect, DoSqliteDriver, D1Driver } from "./runtime/driver";
export type { Driver, Dialect, DriverRow } from "./runtime/driver";
