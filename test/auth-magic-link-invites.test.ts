// Invites as their own kind of magic link (`auth_magic_links.purpose`).
//
// Before: `inviteUser` reused the sign-in machinery whole. Any `requestMagicLink` for the
// address deleted every link it had, the invite included; the send task stamped the sign-in
// TTL on it (an invite lasted 15 minutes); `sendEmail` could not tell an invite from a sign-in
// link; and the account row could only be inserted with the built-in columns, so an app value
// (the person the account belongs to) needed a second statement, and a NOT NULL extra column
// could not be inserted at all.

import { describe, expect, test } from "bun:test";
import type { HandlerContext } from "@pramen/server";
import { Entity, generated, notNull, primaryKey, unique } from "../packages/server/src/sdk/schema";
import { authSchema, createMagicLinkAuth, magicLinkSchema, userHandlers, type MagicLinkOptions, type MagicLinkPurpose } from "../packages/auth/src/index";
import { harness } from "./secfix-auth-harness";

const admin = { userId: "admin", roles: ["admin"] };
const HOUR = 3600;

interface Mail {
  email: string;
  token: string;
  purpose: MagicLinkPurpose;
}

/** A users table with an app column every account must have (`personId`, unique). */
const members = Entity((t) => ({ ...authSchema.auth_users.fields, personId: unique(notNull(t.text())) }));

async function setup(o: Partial<MagicLinkOptions> = {}, extra: Record<string, unknown> = {}) {
  const sent: Mail[] = [];
  const magic = createMagicLinkAuth({ sendEmail: (_c: HandlerContext, a) => void sent.push(a), resendCooldownSeconds: 0, ...o });
  const h = await harness({ ...magic.tasks }, extra);
  const linkRows = async (email: string) =>
    (await h.driver.exec("SELECT purpose, expiresAt, consumedAt FROM auth_magic_links WHERE email = ? ORDER BY createdAt", [email])) as {
      purpose: string | null;
      expiresAt: number;
      consumedAt: number | null;
    }[];
  return { h, sent, magic, linkRows };
}

describe("an invite is its own link", () => {
  test("a sign-in request leaves the pending invite alone, and both reach sendEmail with their purpose", async () => {
    const { h, sent, magic } = await setup();
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(magic.handlers.requestMagicLink, h.ctx(), { email: "ada@acme.test" });
    expect(sent.map((m) => m.purpose)).toEqual(["invite", "login"]);
    const login = await h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token });
    expect(login).toMatchObject({ user: { username: "ada@acme.test" } });
  });

  test("redeeming the invite kills the pending sign-in link, and the reverse", async () => {
    const a = await setup();
    await a.h.run(a.magic.handlers.inviteUser, a.h.ctx(admin), { email: "ada@acme.test" });
    await a.h.run(a.magic.handlers.requestMagicLink, a.h.ctx(), { email: "ada@acme.test" });
    await a.h.run(a.magic.handlers.loginWithMagicLink, a.h.ctx(), { token: a.sent[0]!.token });
    await expect(a.h.run(a.magic.handlers.loginWithMagicLink, a.h.ctx(), { token: a.sent[1]!.token })).rejects.toThrow("invalid or expired link");

    const b = await setup();
    await b.h.run(b.magic.handlers.inviteUser, b.h.ctx(admin), { email: "bob@acme.test" });
    await b.h.run(b.magic.handlers.requestMagicLink, b.h.ctx(), { email: "bob@acme.test" });
    await b.h.run(b.magic.handlers.loginWithMagicLink, b.h.ctx(), { token: b.sent[1]!.token });
    await expect(b.h.run(b.magic.handlers.loginWithMagicLink, b.h.ctx(), { token: b.sent[0]!.token })).rejects.toThrow("invalid or expired link");
    // Only the redeemed link is left, kept for the cooldown.
    expect((await b.linkRows("bob@acme.test")).map((r) => [r.purpose, r.consumedAt != null])).toEqual([[null, true]]);
  });

  test("a re-invite replaces the earlier invite only", async () => {
    const { h, sent, magic } = await setup();
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await expect(h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token })).rejects.toThrow("invalid or expired link");
    expect(await h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[1]!.token })).toMatchObject({ user: { username: "ada@acme.test" } });
  });

  test("a pending invite does not hold a sign-in link back (the cooldown counts sign-in links only)", async () => {
    const { h, sent, magic } = await setup({ resendCooldownSeconds: 60 });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(magic.handlers.requestMagicLink, h.ctx(), { email: "ada@acme.test" });
    await h.run(magic.handlers.requestMagicLink, h.ctx(), { email: "ada@acme.test" });
    expect(sent.map((m) => m.purpose)).toEqual(["invite", "login"]);
  });
});

describe("re-inviting an account that already signed in", () => {
  test("sends a sign-in link with the sign-in lifetime, not a days-long invite", async () => {
    const { h, sent, magic, linkRows } = await setup({ linkTtlSeconds: 900, inviteTtlSeconds: 7 * 24 * HOUR });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token });
    const t0 = Date.now();
    expect(await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" })).toMatchObject({ created: false });
    expect(sent.map((m) => m.purpose)).toEqual(["invite", "login"]);
    const pending = (await linkRows("ada@acme.test")).filter((r) => r.consumedAt == null);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.purpose).toBeNull();
    expect(pending[0]!.expiresAt - t0).toBeLessThan(900_000 + 60_000);
  });

  test("an account with a password and a verified email gets a sign-in link too", async () => {
    const { h, sent, magic } = await setup({ inviteTtlSeconds: 7 * 24 * HOUR });
    await h.driver.exec(`INSERT INTO auth_users (username, passwordHash, roles, active, createdAt, email, emailVerified) VALUES ('ada@acme.test', 'pbkdf2$x', '["user"]', 1, 0, 'ada@acme.test', 1)`, []);
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    expect(sent.map((m) => m.purpose)).toEqual(["login"]);
  });

  test("an invited account that never signed in is re-sent an invite", async () => {
    const { h, sent, magic } = await setup({ inviteTtlSeconds: 7 * 24 * HOUR });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    expect(sent.map((m) => m.purpose)).toEqual(["invite", "invite"]);
  });
});

describe("a legacy send task (raw token, no requestId)", () => {
  test("reports the purpose its row records", async () => {
    const { h, sent, magic } = await setup();
    const token = "legacy-token";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    await h.driver.exec("INSERT INTO auth_magic_links (tokenHash, email, expiresAt, createdAt, purpose) VALUES (?, ?, ?, ?, 'invite')", [hash, "ada@acme.test", Date.now() + 60_000, Date.now()]);
    await magic.tasks.sendMagicLinkEmail!(h.ctx(), { email: "ada@acme.test", token } as never, { id: "x", attempts: 1 });
    expect(sent).toEqual([{ email: "ada@acme.test", token, purpose: "invite" }]);
  });
});

describe("inviteTtlSeconds", () => {
  test("an invite lives inviteTtlSeconds, a sign-in link linkTtlSeconds", async () => {
    const { h, magic, linkRows } = await setup({ linkTtlSeconds: 900, inviteTtlSeconds: 7 * 24 * HOUR });
    const t0 = Date.now();
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(magic.handlers.requestMagicLink, h.ctx(), { email: "ada@acme.test" });
    const [invite, login] = await linkRows("ada@acme.test");
    expect(invite!.purpose).toBe("invite");
    expect(invite!.expiresAt - t0).toBeGreaterThanOrEqual(7 * 24 * HOUR * 1000);
    expect(invite!.expiresAt - t0).toBeLessThan(7 * 24 * HOUR * 1000 + 60_000);
    expect(login!.purpose).toBeNull();
    expect(login!.expiresAt - t0).toBeLessThan(900_000 + 60_000);
  });

  test("an invite past inviteTtlSeconds is refused", async () => {
    const { h, sent, magic } = await setup({ inviteTtlSeconds: 2 * HOUR });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.driver.exec("UPDATE auth_magic_links SET expiresAt = ? WHERE purpose = 'invite'", [Date.now() - 1]);
    await expect(h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token })).rejects.toThrow("invalid or expired link");
  });

  test("is validated at construction: positive, finite, at most 30 days", () => {
    const sendEmail = () => {};
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 30 * 24 * HOUR + 1]) {
      expect(() => createMagicLinkAuth({ sendEmail, inviteTtlSeconds: bad })).toThrow(/inviteTtlSeconds/);
    }
    expect(() => createMagicLinkAuth({ sendEmail, inviteTtlSeconds: 30 * 24 * HOUR })).not.toThrow();
  });

  test("linkTtlSeconds is held to the same bound, so a defaulted invite lifetime is too", () => {
    const sendEmail = () => {};
    for (const bad of [0, -1, Number.NaN, 90 * 24 * HOUR]) {
      expect(() => createMagicLinkAuth({ sendEmail, linkTtlSeconds: bad })).toThrow(/linkTtlSeconds/);
    }
  });

  test("defaults to linkTtlSeconds", async () => {
    const { h, magic, linkRows } = await setup({ linkTtlSeconds: 600 });
    const t0 = Date.now();
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    const [invite] = await linkRows("ada@acme.test");
    expect(invite!.expiresAt - t0).toBeGreaterThanOrEqual(600_000);
    expect(invite!.expiresAt - t0).toBeLessThan(600_000 + 60_000);
  });
});

describe("inviteColumns", () => {
  const schemaOf = { ...authSchema, ...magicLinkSchema, members };
  const opts = { table: "members", inviteColumns: ["personId"], schema: schemaOf };

  test("the app's columns land in the account's own INSERT", async () => {
    const { h, magic } = await setup(opts, { members });
    let inserts = 0;
    h.setBeforeExec((sql) => void (/^\s*insert into "members"/i.test(sql) && inserts++));
    expect(await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns: { personId: "p-1" } })).toMatchObject({ created: true });
    h.setBeforeExec(null);
    expect(inserts).toBe(1);
    expect(await h.raw("ada@acme.test", "members")).toMatchObject({ personId: "p-1", passwordHash: "" });
  });

  test("an INSERT that fails leaves no account, no link and nothing enqueued", async () => {
    const { h, sent, magic } = await setup(opts, { members });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns: { personId: "p-1" } });
    const before = h.enqueued.length;
    // The same person twice: the unique column refuses the second account.
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "bob@acme.test", columns: { personId: "p-1" } })).rejects.toThrow(/UNIQUE/i);
    // And a NOT NULL column without its value is refused before the INSERT.
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "cy@acme.test" })).rejects.toThrow(/required/);
    for (const email of ["bob@acme.test", "cy@acme.test"]) {
      expect(await h.raw(email, "members")).toBeUndefined();
      expect(await h.driver.exec("SELECT 1 FROM auth_magic_links WHERE email = ?", [email])).toHaveLength(0);
    }
    expect(h.enqueued.length).toBe(before);
    expect(sent.map((m) => m.email)).toEqual(["ada@acme.test"]);
  });

  test("a re-invite leaves roles alone, and refuses columns instead of dropping them", async () => {
    const { h, sent, magic } = await setup(opts, { members });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", roles: ["editor"], columns: { personId: "p-1" } });
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns: { personId: "p-2" } })).rejects.toMatchObject({ status: 400 });
    expect(await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", roles: ["admin"] })).toMatchObject({ created: false });
    expect(await h.raw("ada@acme.test", "members")).toMatchObject({ personId: "p-1", roles: '["editor"]' });
    expect(sent).toHaveLength(2); // the first invite and the plain re-invite
  });

  test("with the schema, a NOT NULL column without a value is a clear 400 before any write", async () => {
    const { h, magic } = await setup({ ...opts, schema: schemaOf }, { members });
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" })).rejects.toThrow("column 'personId' is required to create the account");
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns: { personId: null } })).rejects.toMatchObject({ status: 400 });
    expect(await h.raw("ada@acme.test", "members")).toBeUndefined();
    expect(h.enqueued).toHaveLength(0);
  });

  test("two first invites racing: the loser does not 500, it answers created: false", async () => {
    const { h, sent, magic } = await setup();
    // The other invite's INSERT commits between this one's SELECT and INSERT, as on D1.
    let raced = false;
    h.setBeforeExec(async (sql) => {
      if (!raced && /^\s*insert into "auth_users"/i.test(sql)) {
        raced = true;
        await h.driver.exec(`INSERT INTO auth_users (username, passwordHash, roles, active, createdAt) VALUES ('ada@acme.test', '', '["user"]', 1, 0)`, []);
      }
    });
    expect(await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" })).toMatchObject({ ok: true, created: false });
    h.setBeforeExec(null);
    expect(sent.map((m) => m.purpose)).toEqual(["invite"]);
  });

  test("two first invites racing with the same columns: the loser answers created: false", async () => {
    const { h, sent, magic } = await setup(opts, { members });
    h.setBeforeExec(async (sql) => {
      if (/^\s*insert into "members"/i.test(sql)) {
        h.setBeforeExec(null);
        await h.driver.exec(`INSERT INTO "members" (username, passwordHash, roles, active, createdAt, personId) VALUES ('ada@acme.test', '', '["user"]', 1, 0, 'p-1')`, []);
      }
    });
    expect(await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns: { personId: "p-1" } })).toMatchObject({ ok: true, created: false });
    expect(sent.map((m) => m.purpose)).toEqual(["invite"]);
  });

  test("racing with different columns is refused, not dropped", async () => {
    const { h, magic } = await setup(opts, { members });
    h.setBeforeExec(async (sql) => {
      if (/^\s*insert into "members"/i.test(sql)) {
        h.setBeforeExec(null);
        await h.driver.exec(`INSERT INTO "members" (username, passwordHash, roles, active, createdAt, personId) VALUES ('ada@acme.test', '', '["user"]', 1, 0, 'p-0')`, []);
      }
    });
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns: { personId: "p-1" } })).rejects.toThrow(/different values for personId/);
    expect(h.enqueued).toHaveLength(0);
  });

  test("the row it lost to is gone by the re-read: a 409, and no invite goes out", async () => {
    const { h, magic } = await setup();
    h.setBeforeExec(async (sql) => {
      if (!/^\s*insert into "auth_users"/i.test(sql)) return;
      // The other invite wins the INSERT...
      await h.driver.exec(`INSERT INTO auth_users (username, passwordHash, roles, active, createdAt) VALUES ('ada@acme.test', '', '["user"]', 1, 0)`, []);
      // ...and its row is deleted outright before this call reads it back.
      h.setBeforeExec(async (next) => {
        if (/^\s*select username, passwordHash/i.test(next)) {
          h.setBeforeExec(null);
          await h.driver.exec("DELETE FROM auth_users WHERE username = 'ada@acme.test'", []);
        }
      });
    });
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", roles: ["editor"] })).rejects.toMatchObject({ status: 409 });
    expect(h.enqueued).toHaveLength(0);
  });

  test("a racing signup that set a password is refused like an existing one", async () => {
    const { h, magic } = await setup(opts, { members });
    h.setBeforeExec(async (sql) => {
      if (/^\s*insert into "members"/i.test(sql) && !/ON CONFLICT/i.test(sql)) return;
      if (/^\s*insert into "members"/i.test(sql)) {
        h.setBeforeExec(null);
        await h.driver.exec(`INSERT INTO "members" (username, passwordHash, roles, active, createdAt, personId) VALUES ('ada@acme.test', 'pbkdf2$x', '["user"]', 1, 0, 'p-0')`, []);
      }
    });
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns: { personId: "p-1" } })).rejects.toThrow(/delete it before inviting/);
    expect(h.enqueued).toHaveLength(0);
  });

  test("a column the factory did not configure is a 400, and nothing is written", async () => {
    const { h, magic } = await setup(opts, { members });
    for (const columns of [{ roles: '["admin"]' }, { emailVerified: 1 }, { nickname: "x" }, { personId: { nested: true } }, ["p-1"]]) {
      await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns })).rejects.toMatchObject({ status: 400 });
    }
    expect(await h.raw("ada@acme.test", "members")).toBeUndefined();
    expect(h.enqueued).toHaveLength(0);
  });

  test("values are checked against their column's type, like an ORM write", async () => {
    const typed = Entity((t) => ({ ...authSchema.auth_users.fields, personId: t.uuid(), age: t.int(), score: t.real(), vip: t.bool(), note: t.text() }));
    const schema = { ...authSchema, ...magicLinkSchema, typed };
    const { h, magic } = await setup({ table: "typed", inviteColumns: ["personId", "age", "score", "vip", "note"], schema }, { typed });
    for (const columns of [{ personId: "not-a-uuid" }, { age: 1.5 }, { age: "3" }, { score: "x" }, { vip: 2 }, { vip: "yes" }, { note: 7 }]) {
      await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns })).rejects.toMatchObject({ status: 400 });
    }
    expect(await h.raw("ada@acme.test", "typed")).toBeUndefined();
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns: { personId: uuid, age: 3, score: 1.5, vip: true, note: "n" } });
    expect(await h.raw("ada@acme.test", "typed")).toMatchObject({ personId: uuid, age: 3, score: 1.5, vip: 1, note: "n" });
  });

  test("a generated() column is minted by the invite's INSERT", async () => {
    const withId = Entity((t) => ({ ...authSchema.auth_users.fields, username: unique(notNull(t.text())), id: primaryKey(generated(t.uuid())) }));
    const schema = { ...authSchema, ...magicLinkSchema, withId };
    const { h, magic } = await setup({ table: "withId", schema }, { withId });
    expect(await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" })).toMatchObject({ created: true });
    expect(String((await h.driver.exec(`SELECT id FROM "withId" WHERE username = 'ada@acme.test'`, []))[0]!.id)).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("names are checked at construction", () => {
    const sendEmail = () => {};
    // SQLite resolves column names case-insensitively: `EmailVerified` IS emailVerified.
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ["EmailVerified"] })).toThrow(/built-in column 'EmailVerified'/);
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ["personId", "PERSONID"] })).toThrow(/twice/);
    for (const bad of ["__proto__", "constructor", "prototype", "Constructor"]) {
      expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: [bad] })).toThrow(/invalid inviteColumns/);
    }
    // A NOT NULL column without a default that no invite may fill: no invite could ever succeed.
    expect(() => createMagicLinkAuth({ sendEmail, table: "members", schema: schemaOf })).toThrow(/NOT NULL column 'personId'/);
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ["roles"] })).toThrow(/built-in column 'roles'/);
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ["passwordHash"] })).toThrow(/built-in/);
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ['x" = 1; --'] })).toThrow(/invalid inviteColumns/);
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ["a", "a"] })).toThrow(/twice/);
    expect(() => createMagicLinkAuth({ sendEmail, table: "members", inviteColumns: ["nickname"], schema: schemaOf })).toThrow(/no column nickname/);
    expect(() => createMagicLinkAuth({ sendEmail, table: "members", inviteColumns: ["personId"], schema: schemaOf })).not.toThrow();
    expect(() => createMagicLinkAuth({ sendEmail, table: "nope", schema: schemaOf })).toThrow(/not in the schema/);
    // Not strings at all (untyped config).
    for (const bad of [null, undefined, 1]) {
      expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: [bad as never] })).toThrow(/invalid inviteColumns/);
    }
    // The values are only checked against the schema's types, so the schema is required.
    expect(() => createMagicLinkAuth({ sendEmail, table: "members", inviteColumns: ["personId"] })).toThrow(/needs `schema`/);
    // A json/fileRef column is encoded by the ORM, which the raw INSERT bypasses.
    const withJson = Entity((t) => ({ ...authSchema.auth_users.fields, meta: t.json(), avatar: t.fileRef() }));
    for (const c of ["meta", "avatar"]) {
      expect(() => createMagicLinkAuth({ sendEmail, table: "withJson", inviteColumns: [c], schema: { withJson } })).toThrow(/scalar columns only/);
    }
    // A NOT NULL primary key other than the username needs a value too.
    const textPk = Entity((t) => ({ ...authSchema.auth_users.fields, username: unique(notNull(t.text())), code: primaryKey(t.text()) }));
    expect(() => createMagicLinkAuth({ sendEmail, table: "textPk", schema: { textPk } })).toThrow(/NOT NULL column 'code'/);
    // ON CONFLICT (username) needs a constraint behind it.
    const loose = Entity((t) => ({ ...authSchema.auth_users.fields, id: t.id(), username: t.text() }));
    expect(() => createMagicLinkAuth({ sendEmail, table: "loose", schema: { loose } })).toThrow(/'username' its primary key or unique/);
  });

  test("a value under a configured key cannot reach the prototype", async () => {
    const { h, magic } = await setup(opts, { members });
    const columns = JSON.parse('{"personId":"p-1","__proto__":{"polluted":true}}');
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns })).rejects.toMatchObject({ status: 400 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("a sent link dies with the account's deactivation or deletion", () => {
  test("deactivate, reactivate: the invite sent before no longer signs in", async () => {
    const { h, sent, magic } = await setup({ inviteTtlSeconds: 7 * 24 * HOUR });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(magic.handlers.requestMagicLink, h.ctx(), { email: "ada@acme.test" });
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "ada@acme.test", active: false });
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "ada@acme.test", active: true });
    for (const m of sent) await expect(h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: m.token })).rejects.toThrow("invalid or expired link");
  });

  test("deactivated between the send task's re-check and the mint: nothing usable goes out", async () => {
    const { h, sent, magic } = await setup();
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token });
    sent.length = 0;
    h.enqueued.length = 0;
    await h.run(magic.handlers.requestMagicLink, h.ctx(null, { drain: false }), { email: "ada@acme.test" });
    // The task's eligibility SELECT has run; the deactivation lands before its mint UPDATE.
    let fired = false;
    h.setBeforeExec(async (sql) => {
      if (!fired && /^\s*update auth_magic_links set tokenHash/i.test(sql)) {
        fired = true;
        h.setBeforeExec(null);
        await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "ada@acme.test", active: false });
      }
    });
    for (const t of h.enqueued.splice(0)) await magic.tasks[t.kind]!(h.ctx(), t.payload as never, { id: t.kind, attempts: 1 });
    expect(fired).toBe(true);
    expect(sent).toHaveLength(0);
  });

  test("delete, then revive the tombstone: the invite sent before no longer signs in", async () => {
    const { h, sent, magic } = await setup({ inviteTtlSeconds: 7 * 24 * HOUR });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    const link = (await h.driver.exec("SELECT * FROM auth_magic_links WHERE email = 'ada@acme.test'", []))[0] as Record<string, string | number | null>;
    await h.run(userHandlers.deleteUser, h.ctx(admin), { username: "ada@acme.test" });
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "ada@acme.test", active: true });
    await expect(h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token })).rejects.toThrow("invalid or expired link");
    // Even a link row that escaped the delete (minted in a race with it) is older than the
    // deletion's credential stamp, so login refuses it.
    const cols = Object.keys(link);
    await h.driver.exec(`INSERT INTO auth_magic_links (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, cols.map((c) => link[c]!));
    await h.driver.exec("UPDATE auth_magic_links SET createdAt = createdAt - 2000", []);
    await expect(h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token })).rejects.toThrow("invalid or expired link");
  });

  test("deactivating writes the denylist only after the link DELETE succeeded", async () => {
    const { h } = await setup();
    await h.driver.exec(`INSERT INTO auth_users (username, passwordHash, roles, active, createdAt) VALUES ('bob', '', '["user"]', 1, 0)`, []);
    h.setBeforeExec((sql) => {
      if (/^\s*delete from auth_magic_links/i.test(sql)) throw new Error("boom");
    });
    await expect(h.run(userHandlers.setUserActive, h.ctx(admin), { username: "bob", active: false })).rejects.toThrow("boom");
    h.setBeforeExec(null);
    // On the DO the mutation rolls back; a denylist entry written first would outlive it.
    expect(h.kvPuts.filter((p) => p.key.startsWith("authDenied:"))).toHaveLength(0);
  });

  test("on D1 (the deactivation has committed) a failing link DELETE still revokes before it throws", async () => {
    const { h } = await setup();
    await h.driver.exec(`INSERT INTO auth_users (username, passwordHash, roles, active, createdAt) VALUES ('bob', '', '["user"]', 1, 0)`, []);
    h.setBeforeExec((sql) => {
      if (/^\s*delete from auth_magic_links/i.test(sql)) throw new Error("boom");
    });
    await expect(h.run(userHandlers.setUserActive, h.ctx(admin, { store: "d1" }), { username: "bob", active: false })).rejects.toThrow("boom");
    h.setBeforeExec(null);
    expect(h.kvPuts.filter((p) => p.key === "authDenied:bob")).toHaveLength(1);
  });

  test("an app without magicLinkSchema can still deactivate and delete", async () => {
    const { h } = await setup();
    await h.driver.exec(`INSERT INTO auth_users (username, passwordHash, roles, active, createdAt) VALUES ('bob', '', '["user"]', 1, 0)`, []);
    await h.driver.exec("DROP TABLE auth_magic_links", []);
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "bob", active: false });
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "bob", active: true });
    expect(await h.run<unknown>(userHandlers.deleteUser, h.ctx(admin), { username: "bob" })).toEqual({ ok: true });
  });
});
