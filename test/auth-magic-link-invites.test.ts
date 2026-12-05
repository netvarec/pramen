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
import { Entity, notNull, unique } from "../packages/server/src/sdk/schema";
import { authSchema, createMagicLinkAuth, magicLinkSchema, type MagicLinkOptions, type MagicLinkPurpose } from "../packages/auth/src/index";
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
  const opts = { table: "members", inviteColumns: ["personId"] };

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
    // And a NOT NULL column without its value cannot be inserted at all.
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "cy@acme.test" })).rejects.toThrow(/NOT NULL/i);
    for (const email of ["bob@acme.test", "cy@acme.test"]) {
      expect(await h.raw(email, "members")).toBeUndefined();
      expect(await h.driver.exec("SELECT 1 FROM auth_magic_links WHERE email = ?", [email])).toHaveLength(0);
    }
    expect(h.enqueued.length).toBe(before);
    expect(sent.map((m) => m.email)).toEqual(["ada@acme.test"]);
  });

  test("a re-invite does not overwrite them (nor roles)", async () => {
    const { h, magic } = await setup(opts, { members });
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", roles: ["editor"], columns: { personId: "p-1" } });
    expect(await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", roles: ["admin"], columns: { personId: "p-2" } })).toMatchObject({ created: false });
    expect(await h.raw("ada@acme.test", "members")).toMatchObject({ personId: "p-1", roles: '["editor"]' });
  });

  test("a column the factory did not configure is a 400, and nothing is written", async () => {
    const { h, magic } = await setup(opts, { members });
    for (const columns of [{ roles: '["admin"]' }, { emailVerified: 1 }, { nickname: "x" }, { personId: { nested: true } }, ["p-1"]]) {
      await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", columns })).rejects.toMatchObject({ status: 400 });
    }
    expect(await h.raw("ada@acme.test", "members")).toBeUndefined();
    expect(h.enqueued).toHaveLength(0);
  });

  test("names are checked at construction", () => {
    const sendEmail = () => {};
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ["roles"] })).toThrow(/built-in column 'roles'/);
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ["passwordHash"] })).toThrow(/built-in/);
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ['x" = 1; --'] })).toThrow(/invalid inviteColumns/);
    expect(() => createMagicLinkAuth({ sendEmail, inviteColumns: ["a", "a"] })).toThrow(/twice/);
    expect(() => createMagicLinkAuth({ sendEmail, table: "members", inviteColumns: ["nickname"], schema: schemaOf })).toThrow(/no column nickname/);
    expect(() => createMagicLinkAuth({ sendEmail, table: "members", inviteColumns: ["personId"], schema: schemaOf })).not.toThrow();
    expect(() => createMagicLinkAuth({ sendEmail, table: "nope", schema: schemaOf })).toThrow(/not in the schema/);
  });
});
