// @pramen/auth user management: admin (listUsers / setUserRoles / setUserActive) +
// self-service (changeEmail / changePassword), authorized declaratively by
// authPolicies(), NOT imperative role checks. Runs on the default `main` tenant
// (signup is anonymous). Proves: passwordHash is never projected, admin-only ops are
// ACL-gated (a regular user is denied), self ops are scoped to the caller's own row,
// deactivation blocks login, and a password change rotates the credential.

import { assert, http, token } from "../lib";
import type { Row } from "@pramen/server";
import type { JsonValue } from "@pramen/server";

export async function runUserManagement(base: string): Promise<void> {
  const call = http(base, "main");
  const admin = await token("admin", ["admin"]); // userId = "admin"

  // Seed two real users via signup (role ["user"]). Their tokens carry userId=username.
  const aliceSignup = await call("signup", { username: "um_alice", password: "password123" });
  const bobSignup = await call("signup", { username: "um_bob", password: "password123" });
  assert(aliceSignup.body.ok && bobSignup.body.ok, "um: seeded two users via signup");
  const alice = aliceSignup.body.result.token;

  // --- admin: listUsers projects out passwordHash ---------------------------
  const list = await call("listUsers", { limit: 200 }, admin);
  assert(list.body.ok && Array.isArray(list.body.result), "um: admin listUsers returns rows");
  const rows = list.body.result as Row[];
  assert(rows.some((r) => r.username === "um_alice"), "um: a seeded user appears in the admin listing");
  assert(
    rows.every((r) => !("passwordHash" in r)),
    "um: passwordHash is NEVER projected to the admin listing",
  );

  // --- admin: setUserRoles --------------------------------------------------
  const promote = await call("setUserRoles", { username: "um_alice", roles: ["user", "editor"] }, admin);
  assert(promote.body.ok, "um: admin setUserRoles succeeds");
  assert(
    JSON.stringify(promote.body.result.roles) === JSON.stringify(["user", "editor"]),
    "um: setUserRoles echoes the new roles",
  );

  // a regular user cannot setUserRoles (ACL denies writing `roles` / another row)
  const escalate = await call("setUserRoles", { username: "um_bob", roles: ["admin"] }, alice);
  assert(escalate.status === 403, "um: a non-admin setUserRoles is denied (403)");

  // --- self-service: listUsers as a user sees ONLY itself -------------------
  const selfList = await call("listUsers", {}, alice);
  assert(selfList.body.ok, "um: a user may call listUsers");
  const selfRows = selfList.body.result as Row[];
  assert(
    selfRows.length >= 1 && selfRows.every((r) => r.username === "um_alice"),
    "um: the self policy scopes listUsers to the caller's own row",
  );
  assert(selfRows.every((r) => !("roles" in r)), "um: the self projection excludes roles");

  // --- self-service: changeEmail -------------------------------------------
  const badEmail = await call("changeEmail", { email: "not-an-email" }, alice);
  assert(badEmail.status === 400, "um: changeEmail rejects a malformed address (400)");
  // The email is the reset channel, so moving it is a credential op for a password account.
  const bareSession = await call("changeEmail", { email: "alice@new.example.com" }, alice);
  assert(bareSession.status === 401, "um: changeEmail without the current password is refused (401)");
  const newEmail = await call("changeEmail", { email: "alice@new.example.com", currentPassword: "password123" }, alice);
  assert(newEmail.body.ok && newEmail.body.result.email === "alice@new.example.com", "um: changeEmail updates own email");

  // a user cannot change another user's email (the self policy scopes to own row)
  // There's no input to target another row, so this is implicit; instead prove the
  // admin path is the only cross-user writer (covered by setUserRoles above).

  // --- self-service: changePassword rotates the credential ------------------
  const wrongCurrent = await call("changePassword", { currentPassword: "nope", newPassword: "brandnew123" }, alice);
  assert(wrongCurrent.status === 401, "um: changePassword with a wrong current password → 401");
  const changed = await call("changePassword", { currentPassword: "password123", newPassword: "brandnew123" }, alice);
  assert(changed.body.ok && changed.body.result?.ok === true, "um: changePassword succeeds");
  // A credential change retires every earlier session, so the result carries the one to use.
  assert(typeof changed.body.result?.token === "string", "um: changePassword returns a fresh session token");
  const oldLogin = await call("login", { username: "um_alice", password: "password123" });
  assert(oldLogin.status === 401, "um: the old password no longer logs in (401)");
  const newLogin = await call("login", { username: "um_alice", password: "brandnew123" });
  assert(newLogin.body.ok && typeof newLogin.body.result.token === "string", "um: the new password logs in");

  // --- self-service: a passwordless account sets its FIRST password ---------
  // Účet z pozvánky / magic linku má prázdný passwordHash. `changePassword` po něm dřív
  // chtěl SOUČASNÉ heslo, takže si ho přihlášený uživatel nemohl nastavit vůbec: dostal
  // „current password is incorrect" o hesle, které nikdy neexistovalo. Teď smí prázdnou
  // přihrádku zaplnit sezení; obsazenou pořád jen ten, kdo staré heslo zná (výš).
  const invited = await call("inviteUser", { email: "um_invited@example.com", roles: ["user"] }, admin);
  assert(invited.body.ok, "um: admin invites a passwordless user");
  // Heslo o platné délce, jen prostě žádné nemá: prázdný hash nesmí ověřit NIC (kdyby ho
  // `verifyPassword` brala jako „schéma neznám, projdi“, byl by účet z pozvánky otevřený).
  const noPasswordLogin = await call("login", { username: "um_invited@example.com", password: "anything123" });
  assert(noPasswordLogin.status === 401, "um: an invited user cannot log in before setting a password");

  const invitedToken = await token("um_invited@example.com", ["user"]);
  const firstSet = await call("changePassword", { currentPassword: "", newPassword: "firstpassword" }, invitedToken);
  assert(
    firstSet.body.ok && firstSet.body.result?.firstPassword === true,
    "um: an invited user sets a first password with an empty currentPassword",
  );
  const afterSet = await call("login", { username: "um_invited@example.com", password: "firstpassword" });
  assert(afterSet.body.ok && Boolean(afterSet.body.result.token), "um: the newly set password logs in");
  // …a od té chvíle je to obyčejný účet s heslem, tedy zase pod ochranou současného hesla.
  // (Se sezením, které změna vrátila: to původní změna hesla zneplatnila.)
  const nowLocked = await call("changePassword", { currentPassword: "", newPassword: "secondpassword" }, firstSet.body.result.token);
  assert(nowLocked.status === 401, "um: once set, the password can no longer be replaced from the session alone");

  // --- admin: deactivate blocks login, reactivate restores it ---------------
  const deactivate = await call("setUserActive", { username: "um_bob", active: false }, admin);
  // bool columns read back as SQLite 0/1 (pramen stores booleans as INTEGER, no read-decode).
  assert(deactivate.body.ok && Number(deactivate.body.result.active) === 0, "um: admin deactivates a user");
  const blocked = await call("login", { username: "um_bob", password: "password123" });
  assert(blocked.status === 401, "um: a deactivated user cannot log in (401)");
  const reactivate = await call("setUserActive", { username: "um_bob", active: true }, admin);
  assert(reactivate.body.ok, "um: admin reactivates the user");
  const restored = await call("login", { username: "um_bob", password: "password123" });
  assert(restored.body.ok, "um: the reactivated user can log in again");

  // an admin cannot deactivate their own account (foot-gun guard)
  const selfOff = await call("setUserActive", { username: "admin", active: false }, admin);
  assert(selfOff.status === 400, "um: an admin cannot deactivate their own account (400)");

  // --- email uniqueness ------------------------------------------------------
  // alice set alice@new.example.com above; bob trying to take it gets a clean 400.
  const bobLogin = await call("login", { username: "um_bob", password: "password123" });
  const bobTok = bobLogin.body.result.token;
  const clash = await call("changeEmail", { email: "alice@new.example.com", currentPassword: "password123" }, bobTok);
  assert(clash.status === 400, "um: changeEmail rejects an email already in use (400, not 500)");

  // regression: a magic link for an address a password user holds as CONTACT email must
  // NOT resolve to that account: login keys on the immutable username, not the mutable
  // email, so this makes a separate passwordless account (no squatting / takeover, no 500).
  await call("requestMagicLink", { email: "alice@new.example.com" });
  // the email (dev token stash) is sent from a task after commit, so drain before reading it
  await fetch(`${base}/admin/tasks/drain`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${admin}` }, body: JSON.stringify({ tenant: "main" }) });
  const mlTok = (await call("__magicInbox", { email: "alice@new.example.com" }, admin)).body.result.token;
  const mlLogin = await call("loginWithMagicLink", { token: mlTok });
  assert(
    mlLogin.body.ok && mlLogin.body.result.user.username === "alice@new.example.com",
    "um: magic-link keys on username, so a contact-email match does NOT take over the password account",
  );

  // --- an invite is its own link -----------------------------------------------
  // Before purposes, any requestMagicLink for the address deleted the pending invite, and the
  // invite expired with the 15-minute sign-in TTL. Here the sign-in request comes after the
  // invite: both links must go out, and redeeming the invite retires the sign-in link.
  const invitee = "um_invitee@example.com";
  const inv = await call("inviteUser", { email: invitee, roles: ["user"] }, admin);
  assert(inv.body.ok && inv.body.result?.created === true, "um: admin invites a passwordless user (invite link)");
  const reqAfterInvite = await call("requestMagicLink", { email: invitee });
  assert(reqAfterInvite.body.ok, "um: a sign-in request for the invited address answers ok");
  await fetch(`${base}/admin/tasks/drain`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${admin}` }, body: JSON.stringify({ tenant: "main" }) });
  const inviteTok = (await call("__magicInbox", { email: invitee, purpose: "invite" }, admin)).body.result.token;
  const signInTok = (await call("__magicInbox", { email: invitee }, admin)).body.result.token;
  assert(
    typeof inviteTok === "string" && typeof signInTok === "string" && inviteTok !== signInTok,
    "um: the invite and the later sign-in link are both sent, as two links (a pending invite does not hold the sign-in link back)",
  );
  const inviteLogin = await call("loginWithMagicLink", { token: inviteTok });
  assert(
    inviteLogin.body.ok && inviteLogin.body.result.user.username === invitee,
    "um: the invite still signs in after a sign-in request (the request did not wipe it)",
  );
  const staleSignIn = await call("loginWithMagicLink", { token: signInTok });
  assert(staleSignIn.status === 401, "um: redeeming the invite retired the pending sign-in link (401)");

  // --- admin: deleteUser (delete by a non-`id` PK) ---------------------------
  const noSelfDelete = await call("deleteUser", { username: "admin" }, admin);
  assert(noSelfDelete.status === 400, "um: an admin cannot delete their own account (400)");
  const del = await call("deleteUser", { username: "um_bob" }, admin);
  assert(del.body.ok && del.body.result?.ok === true, "um: admin deleteUser succeeds");
  const goneLogin = await call("login", { username: "um_bob", password: "password123" });
  assert(goneLogin.status === 401, "um: a deleted user can no longer log in (401)");
  // The row stays as an inactive tombstone, so the username is never handed to someone else.
  const goneList = await call("listUsers", { limit: 200 }, admin);
  const tomb = (goneList.body.result as Row[]).find((r) => r.username === "um_bob");
  assert(tomb !== undefined && Number(tomb.active) === 0 && tomb.email == null, "um: the deleted user remains as an inactive tombstone without an email");
  const reclaim = await call("signup", { username: "um_bob", password: "squatter123" });
  assert(reclaim.status === 400, "um: a deleted username cannot be signed up again (400)");

  // --- hardening: the SYSTEM-scope admin data API does NOT leak passwordHash --
  const adminData = await fetch(`${base}/admin/data`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${admin}` },
    body: JSON.stringify({ tenant: "main", table: "auth_users", op: "list", limit: 200 }),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  assert(adminData.body.ok && Array.isArray(adminData.body.result), "um: /admin/data lists auth_users");
  assert(
    (adminData.body.result as Row[]).every((r) => !("passwordHash" in r)),
    "um: hidden(): /admin/data never returns passwordHash even under SYSTEM scope",
  );

  // --- factory over a CUSTOM table (the multi-tenant accounts / Tah pattern) ---
  // createUserHandlers({ table: "org_accounts" }) + authPolicies({ table, prefix,
  // adminReadFields/adminWriteFields incl "tenants" }) manage a table the package
  // doesn't own, exposing + permitting an extra column.
  const adminData2 = (body: JsonValue) =>
    fetch(`${base}/admin/data`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${admin}` },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

  await adminData2({
    tenant: "main",
    table: "org_accounts",
    op: "create",
    values: { username: "acct1", passwordHash: "", roles: ["member"], tenants: ["t1"], createdAt: 1 },
  });
  const orgList = await call("listOrgAccounts", { limit: 50 }, admin);
  const acct = (orgList.body.result as Row[]).find((r) => r.username === "acct1");
  assert(
    acct != null && JSON.stringify(acct.tenants) === JSON.stringify(["t1"]),
    "um(factory): listOrgAccounts over a custom table projects the extra `tenants` column",
  );
  assert(acct != null && !("passwordHash" in acct), "um(factory): passwordHash stays hidden on the custom table");
  const setTenants = await call("setOrgAccountTenants", { username: "acct1", tenants: ["t1", "t2"] }, admin);
  assert(
    setTenants.body.ok && JSON.stringify(setTenants.body.result.tenants) === JSON.stringify(["t1", "t2"]),
    "um(factory): admin can write the extra `tenants` column (authPolicies adminWriteFields)",
  );
  const setRoles = await call("setOrgAccountRoles", { username: "acct1", roles: ["member", "lead"] }, admin);
  assert(setRoles.body.ok, "um(factory): the prefixed setUserRoles works over the custom table");
}
