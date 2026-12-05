// createMagicLinkAuth({ signup: false }): invite-only magic links.
//
// Without it, requestMagicLink recorded a link and mailed it to ANY address, and
// loginWithMagicLink created a row for it. With `defaultRoles: []` that row got no access, but
// the app still sent mail from its domain to whatever address anyone typed and kept the junk
// rows. Invite-only answers the same `{ ok: true }` and does nothing for an address without an
// active account, re-checks right before the send task mints, and never creates a row at login.
//
// Also covered for the default (`signup: true`): a deactivated account is sent nothing, where it
// used to get a link that login then refused.

import { describe, expect, test } from "bun:test";
import { createMagicLinkAuth, userHandlers } from "../packages/auth/src/index";
import { harness, recorder, type Sent } from "./secfix-auth-harness";

const admin = { userId: "admin", roles: ["admin"] };

async function setup(signup?: boolean) {
  const sent: Sent[] = [];
  const magic = createMagicLinkAuth({ sendEmail: recorder(sent, "magic"), resendCooldownSeconds: 0, signup });
  const h = await harness({ ...magic.tasks });
  const links = async (email: string) => (await h.driver.exec("SELECT * FROM auth_magic_links WHERE email = ?", [email])).length;
  /** Run the enqueued send tasks now, as the drainer would after commit. */
  const drain = async () => {
    for (const t of h.enqueued.splice(0)) await magic.tasks[t.kind]!(h.ctx(), t.payload as never, { id: t.kind, attempts: 1 });
  };
  return { h, sent, magic, links, drain };
}

describe("signup: false", () => {
  test("an unknown address: ok, no link row, nothing enqueued or sent", async () => {
    const { h, sent, magic, links } = await setup(false);
    expect(await h.run<unknown>(magic.handlers.requestMagicLink, h.ctx(), { email: "stranger@else.test" })).toEqual({ ok: true });
    expect(await links("stranger@else.test")).toBe(0);
    expect(h.enqueued).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(await h.raw("stranger@else.test")).toBeUndefined();
  });

  test("an invited (active) account gets its link and signs in", async () => {
    const { h, sent, magic } = await setup(false);
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test", roles: ["editor"] });
    sent.length = 0;
    expect(await h.run<unknown>(magic.handlers.requestMagicLink, h.ctx(), { email: "ada@acme.test" })).toEqual({ ok: true });
    expect(sent.map((m) => m.email)).toEqual(["ada@acme.test"]);
    const login = await h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token });
    expect(login).toMatchObject({ user: { username: "ada@acme.test", roles: ["editor"] } });
  });

  test("a deactivated account: ok, nothing recorded or sent", async () => {
    const { h, sent, magic, links } = await setup(false);
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "ada@acme.test", active: false });
    sent.length = 0;
    await h.driver.exec("DELETE FROM auth_magic_links", []);
    expect(await h.run<unknown>(magic.handlers.requestMagicLink, h.ctx(), { email: "ada@acme.test" })).toEqual({ ok: true });
    expect(await links("ada@acme.test")).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test("an account deleted outright before the drain: the task drops the pending row and sends nothing", async () => {
    const { h, sent, magic, drain } = await setup(false);
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    sent.length = 0;
    await h.run(magic.handlers.requestMagicLink, h.ctx(null, { drain: false }), { email: "ada@acme.test" });
    h.enqueued.splice(0, h.enqueued.length - 1); // keep only the request's send
    await h.driver.exec("DELETE FROM auth_users WHERE username = 'ada@acme.test'", []);
    await drain();
    expect(sent).toHaveLength(0);
    // The request's pending row is gone; the invite's own (already sent) link is a different
    // purpose, which a sign-in request leaves alone.
    expect((await h.driver.exec("SELECT * FROM auth_magic_links WHERE email = ? AND purpose IS NULL", ["ada@acme.test"])).length).toBe(0);
  });

  test("an account deleted (tombstoned) before the drain: nothing sent", async () => {
    const { h, sent, magic, drain } = await setup(false);
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    sent.length = 0;
    await h.run(magic.handlers.requestMagicLink, h.ctx(null, { drain: false }), { email: "ada@acme.test" });
    h.enqueued.splice(0, h.enqueued.length - 1);
    await h.run(userHandlers.deleteUser, h.ctx(admin), { username: "ada@acme.test" });
    await drain();
    expect(sent).toHaveLength(0);
  });

  test("a link whose row is gone creates no account: the same opaque 401 as a bad token", async () => {
    const { h, sent, magic } = await setup(false);
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    const token = sent.at(-1)!.token;
    await h.driver.exec("DELETE FROM auth_users WHERE username = 'ada@acme.test'", []);
    await expect(h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token })).rejects.toThrow("invalid or expired link");
    expect(await h.raw("ada@acme.test")).toBeUndefined();
  });

  test("a hand-planted link for an unknown address cannot create a row", async () => {
    // A link row that bypassed requestMagicLink (an older deployment's pending link, say):
    // login still refuses to create the account.
    const { h, magic } = await setup(false);
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("planted-token"))))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    await h.driver.exec("INSERT INTO auth_magic_links (tokenHash, email, expiresAt, createdAt) VALUES (?, ?, ?, ?)", [
      hash,
      "stranger@else.test",
      Date.now() + 60_000,
      Date.now(),
    ]);
    await expect(h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: "planted-token" })).rejects.toThrow("invalid or expired link");
    expect(await h.raw("stranger@else.test")).toBeUndefined();
  });
});

describe("signup: true (the default)", () => {
  test("an unknown address still gets a link and the login creates the account", async () => {
    const { h, sent, magic } = await setup();
    await h.run(magic.handlers.requestMagicLink, h.ctx(), { email: "new@acme.test" });
    expect(sent.map((m) => m.email)).toEqual(["new@acme.test"]);
    expect(await h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token })).toMatchObject({ user: { username: "new@acme.test", roles: ["user"] } });
    expect(await h.raw("new@acme.test")).toBeDefined();
  });

  test("a deactivated account is sent nothing at request time", async () => {
    const { h, sent, magic, links } = await setup();
    await h.run(magic.handlers.requestMagicLink, h.ctx(), { email: "bob@acme.test" });
    await h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token });
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "bob@acme.test", active: false });
    sent.length = 0;
    await h.driver.exec("DELETE FROM auth_magic_links", []);
    expect(await h.run<unknown>(magic.handlers.requestMagicLink, h.ctx(), { email: "bob@acme.test" })).toEqual({ ok: true });
    expect(await links("bob@acme.test")).toBe(0);
    expect(sent).toHaveLength(0);
  });

  test("an account deactivated between the request and the drain is sent nothing", async () => {
    const { h, sent, magic, links, drain } = await setup();
    await h.run(magic.handlers.requestMagicLink, h.ctx(), { email: "bob@acme.test" });
    await h.run(magic.handlers.loginWithMagicLink, h.ctx(), { token: sent[0]!.token });
    sent.length = 0;
    h.enqueued.length = 0;
    await h.run(magic.handlers.requestMagicLink, h.ctx(null, { drain: false }), { email: "bob@acme.test" });
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "bob@acme.test", active: false });
    await drain();
    expect(sent).toHaveLength(0);
    expect(await links("bob@acme.test")).toBe(0); // the request replaced the first link; the task dropped its own
  });
});

describe("inviteUser", () => {
  test("refuses a deactivated or deleted account instead of answering ok for a link that never goes out", async () => {
    const { h, sent, magic } = await setup(false);
    await h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" });
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "ada@acme.test", active: false });
    sent.length = 0;
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" })).rejects.toThrow(/deactivated or deleted/);
    await h.run(userHandlers.setUserActive, h.ctx(admin), { username: "ada@acme.test", active: true });
    await h.run(userHandlers.deleteUser, h.ctx(admin), { username: "ada@acme.test" });
    await expect(h.run(magic.handlers.inviteUser, h.ctx(admin), { email: "ada@acme.test" })).rejects.toThrow(/deactivated or deleted/);
    expect(sent).toHaveLength(0);
  });
});
