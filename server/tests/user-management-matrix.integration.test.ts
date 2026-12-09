/**
 * User-management matrix suite (integration) — the owner's eight
 * user-management rules of 2026-12-08, proven end to end over real
 * HTTP logins against a real MariaDB + SMTP sink:
 *
 *   1. Super Admin can invite Super Admin, Admin and Store Admin.
 *   2. Admin can invite Admin and Store Admin only.
 *   3. Store Admin cannot invite anyone.
 *   4. Super Admin can remove Admin and Store Admin.
 *   5. Admin can remove Store Admin only.
 *   6. Super Admin can re-invite a removed Admin/Store Admin.
 *   7. Admin can re-invite a removed Store Admin.
 *   8. At most 3 Super Admins ever (invite + acceptance both refuse
 *      the 4th); Admin and Store Admin counts are unlimited.
 *
 * Plus the alignment rules that keep the matrix honest: removal and
 * role change are strictly-below-rank (no peer/higher actions, role
 * change is not a backdoor) — with the owner's peer exception of
 * 2026-12-09: a Super Admin may remove or demote ANOTHER Super Admin
 * while at least one other active Super Admin remains (asserted in
 * tests 4-5 and the role-change test, including the survivor and
 * self-action boundaries). Role assignment itself stays
 * Super Admin-only (an Admin's PUT is refused at the permission
 * layer), and an Admin cannot revoke a Super Admin invitation.
 *
 * Own database (bodhisattva_test_usermgmt), migrated + seeded in
 * beforeAll like the cap suite. Guarded by INTEGRATION_DB=1.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import request from "supertest";
import { authenticator } from "otplib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type AppConfig } from "../src/config/env.js";
import { createDatabase, type DatabaseHandle } from "../src/database/client.js";
import { hashPassword } from "../src/utils/password.js";
import { testEnv } from "./helpers.js";

const RUN = process.env.INTEGRATION_DB === "1";
const serverDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const DB_NAME = "bodhisattva_test_usermgmt";
const DB_URL = `mysql://${process.env.DB_USER ?? "bodhisattva"}:${
  process.env.DB_PASSWORD ?? ""
}@127.0.0.1:3306/${DB_NAME}`;
const MAILBOX = "/tmp/mailbox";
const runId = Date.now().toString(36);

const ROOT = `root-${runId}@example.com`;
const ADMIN_ACTOR = `aactor-${runId}@example.com`;
const STORE_ACTOR = `sactor-${runId}@example.com`;
const ROOT_PASS = "root-password-123";
const USER_PASS = "user-password-123";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function nextTotpStep() {
  const msIntoStep = Date.now() % 30000;
  await sleep(30000 - msIntoStep + 400);
}

function decodeQuotedPrintable(raw: string): string {
  return raw
    .replace(/=\r\n/g, "")
    .replace(/=\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
}
function mailboxFiles(): string[] {
  try {
    return readdirSync(MAILBOX).filter((f) => f.endsWith(".eml")).sort();
  } catch {
    return [];
  }
}
function mailboxTexts(exclude?: Set<string>): string[] {
  return mailboxFiles()
    .filter((f) => !exclude?.has(f))
    .map((f) => decodeQuotedPrintable(readFileSync(path.join(MAILBOX, f), "utf8")));
}
async function invitationTokenFor(
  email: string,
  exclude?: Set<string>,
  timeoutMs = 20000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const mail = mailboxTexts(exclude).find(
      (t) => t.includes(email) && t.includes("accept-invitation?token="),
    );
    if (mail) {
      const match = mail.match(/accept-invitation\?token=([A-Za-z0-9_-]+)/);
      if (match) return match[1];
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for invitation mail for ${email}`);
}

describe.skipIf(!RUN)("user-management matrix (integration)", () => {
  let config: AppConfig;
  let handle: DatabaseHandle;
  let app: ReturnType<typeof createApp>;
  let rootId = 0;
  const secrets = new Map<string, string>();

  type Actor = { agent: ReturnType<typeof request.agent>; csrf: string };

  async function insertUser(email: string, role: string): Promise<number> {
    const pool = handle.pool;
    const hash = await hashPassword(USER_PASS);
    const [ins] = await pool.query(
      "INSERT INTO users (full_name, email, email_normalized, password_hash, status, email_verified_at) VALUES (?, ?, ?, ?, 'ACTIVE', NOW(3))",
      [`User ${email}`, email, email, hash],
    );
    const id = (ins as { insertId: number }).insertId;
    await pool.query(
      "INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = ?",
      [id, role],
    );
    return id;
  }

  /** First login for an account: completes MFA enrolment if asked. */
  async function enrolAgent(email: string, pass: string) {
    const agent = request.agent(app);
    const login = await agent.post("/api/auth/login").send({ email, password: pass });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const csrf = login.body.csrfToken as string;
    if (login.body.authLevel === "enrolment_required") {
      const enrol = await agent.post("/api/auth/mfa/enrol").set("X-CSRF-Token", csrf).send({});
      expect(enrol.status, JSON.stringify(enrol.body)).toBe(200);
      const userSecret = enrol.body.secret as string;
      secrets.set(email, userSecret);
      const confirm = await agent
        .post("/api/auth/mfa/confirm")
        .set("X-CSRF-Token", csrf)
        .send({ code: authenticator.generate(userSecret) });
      expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);
    }
    return { agent, csrf };
  }

  /** Fresh login (with MFA verify) so the step-up stamp is fresh. */
  async function loginAgent(email: string, pass: string) {
    const known = secrets.get(email);
    if (!known) return enrolAgent(email, pass);
    const agent = request.agent(app);
    const login = await agent.post("/api/auth/login").send({ email, password: pass });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const csrf = login.body.csrfToken as string;
    if (login.body.authLevel !== "full") {
      await nextTotpStep();
      const verify = await agent
        .post("/api/auth/mfa/verify")
        .set("X-CSRF-Token", csrf)
        .send({ code: authenticator.generate(known) });
      expect(verify.status, JSON.stringify(verify.body)).toBe(200);
    }
    return { agent, csrf };
  }

  async function rolesOf(email: string): Promise<string[]> {
    const [rows] = await handle.pool.query(
      "SELECT r.code AS code FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN users u ON u.id = ur.user_id WHERE u.email_normalized = ?",
      [email],
    );
    return (rows as Array<{ code: string }>).map((r) => r.code);
  }

  async function activeSuperAdmins(): Promise<number> {
    const [rows] = await handle.pool.query(
      "SELECT COUNT(*) AS c FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN users u ON u.id = ur.user_id WHERE r.code = 'SUPER_ADMIN' AND u.status = 'ACTIVE' AND u.deleted_at IS NULL",
    );
    return (rows as Array<{ c: number }>)[0].c;
  }

  beforeAll(async () => {
    const env = testEnv({
      NODE_ENV: "test",
      DB_HOST: process.env.DB_HOST ?? "127.0.0.1",
      DB_PORT: process.env.DB_PORT ?? "3306",
      DB_NAME,
      DB_USER: process.env.DB_USER,
      DB_PASSWORD: process.env.DB_PASSWORD,
      DATABASE_URL: undefined,
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: "1025",
      APP_URL: "http://localhost:5173",
    });
    config = loadConfig(env);
    handle = createDatabase(config);
    await handle.ping();

    execFileSync("npx", ["tsx", "src/database/migrate.ts"], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: DB_URL },
      encoding: "utf8",
    });
    const pool = handle.pool;
    const tables = [
      "credit_notes", "invoices", "email_outbox",
      "invoice_template_versions", "invoice_templates",
      "inventory_movements", "order_status_history", "order_items",
      "orders", "cart_items", "carts", "customer_addresses",
      "invoice_sequences", "product_images", "product_variants",
      "products", "product_categories", "gallery_items", "exhibitions",
      "collections", "news_articles", "news_categories",
      "foundation_programs", "testimonials", "page_sections",
      "page_revisions", "pages", "menu_items", "menus", "site_settings",
      "media_assets", "media_folders", "user_roles", "user_sessions",
      "email_verification_codes", "password_reset_tokens", "invitations",
      "mfa_recovery_codes", "mfa_credentials", "audit_logs",
      "rate_limits", "users",
    ];
    await pool.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const table of tables) {
      await pool.query(`DELETE FROM \`${table}\``);
    }
    await pool.query("SET FOREIGN_KEY_CHECKS = 1");
    execFileSync("npx", ["tsx", "src/database/seed.ts"], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: DB_URL },
      encoding: "utf8",
    });

    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "test",
      DB_HOST: "127.0.0.1",
      DB_PORT: "3306",
      DB_NAME,
      BOOTSTRAP_SUPER_ADMIN_EMAIL: ROOT,
      BOOTSTRAP_SUPER_ADMIN_NAME: "Root Admin",
      BOOTSTRAP_SUPER_ADMIN_PASSWORD: ROOT_PASS,
      DATABASE_URL: DB_URL,
    };
    execFileSync("npx", ["tsx", "src/cli/bootstrap-super-admin.ts"], {
      cwd: serverDir,
      env: cliEnv,
      encoding: "utf8",
    });
    const [rootRows] = await pool.query("SELECT id FROM users WHERE email_normalized = ?", [ROOT]);
    rootId = (rootRows as Array<{ id: number }>)[0].id;

    await insertUser(ADMIN_ACTOR, "ADMIN");
    await insertUser(STORE_ACTOR, "STORE_ADMIN");

    app = createApp({ config, database: handle, logger: pino({ level: "silent" }) });

    // Enrol the three actors once; later tests re-login for a fresh
    // step-up stamp.
    await enrolAgent(ROOT, ROOT_PASS);
    await enrolAgent(ADMIN_ACTOR, USER_PASS);
    await enrolAgent(STORE_ACTOR, USER_PASS);
  }, 240000);

  afterAll(async () => {
    await handle.close();
  });

  it("1-3: invite matrix — SA invites all, Admin invites Admin/Store only, Store invites none", async () => {
    const sa = await loginAgent(ROOT, ROOT_PASS);
    const admin = await loginAgent(ADMIN_ACTOR, USER_PASS);
    const store = await loginAgent(STORE_ACTOR, USER_PASS);

    const invite = (
      who: Actor,
      email: string,
      role: string,
    ) =>
      who.agent
        .post("/api/admin/invitations")
        .set("X-CSRF-Token", who.csrf)
        .send({ email, role });

    // (1) Super Admin invites every administrative role.
    const saInvite = await invite(sa, `inv-sa-${runId}@example.com`, "SUPER_ADMIN");
    expect(saInvite.status, JSON.stringify(saInvite.body)).toBe(201);
    const saAdminInvite = await invite(sa, `inv-sa-admin-${runId}@example.com`, "ADMIN");
    expect(saAdminInvite.status, JSON.stringify(saAdminInvite.body)).toBe(201);
    const saStoreInvite = await invite(sa, `inv-sa-store-${runId}@example.com`, "STORE_ADMIN");
    expect(saStoreInvite.status, JSON.stringify(saStoreInvite.body)).toBe(201);

    // (2) Admin invites Admin and Store Admin, never Super Admin.
    const adminSa = await invite(admin, `inv-ad-sa-${runId}@example.com`, "SUPER_ADMIN");
    expect(adminSa.status, JSON.stringify(adminSa.body)).toBe(403);
    const adminAdmin = await invite(admin, `inv-ad-admin-${runId}@example.com`, "ADMIN");
    expect(adminAdmin.status, JSON.stringify(adminAdmin.body)).toBe(201);
    const adminStore = await invite(admin, `inv-ad-store-${runId}@example.com`, "STORE_ADMIN");
    expect(adminStore.status, JSON.stringify(adminStore.body)).toBe(201);

    // (3) Store Admin cannot invite at all (no invitations.create in
    // the STORE_ADMIN matrix — refused at the permission layer).
    const storeStore = await invite(store, `inv-st-store-${runId}@example.com`, "STORE_ADMIN");
    expect(storeStore.status, JSON.stringify(storeStore.body)).toBe(403);
    const storeAdmin = await invite(store, `inv-st-admin-${runId}@example.com`, "ADMIN");
    expect(storeAdmin.status, JSON.stringify(storeAdmin.body)).toBe(403);

    // Revoke alignment: an Admin cannot revoke the Super Admin's
    // pending SUPER_ADMIN invitation (above their rank); the Super
    // Admin can. The remaining matrix invitations are revoked so the
    // Super Admin seat count stays clean for the cap test.
    const revoke = (
      who: Actor,
      id: number,
    ) =>
      who.agent
        .post(`/api/admin/invitations/${id}/revoke`)
        .set("X-CSRF-Token", who.csrf)
        .send({});
    const adminRevoke = await revoke(admin, saInvite.body.id as number);
    expect(adminRevoke.status, JSON.stringify(adminRevoke.body)).toBe(403);
    expect((await revoke(sa, saInvite.body.id as number)).status).toBe(200);
    expect((await revoke(sa, saAdminInvite.body.id as number)).status).toBe(200);
    expect((await revoke(sa, saStoreInvite.body.id as number)).status).toBe(200);
    expect((await revoke(admin, adminAdmin.body.id as number)).status).toBe(200);
    expect((await revoke(admin, adminStore.body.id as number)).status).toBe(200);
  }, 240000);

  it("4-5: remove matrix — strictly-below-rank removal over HTTP, plus the Super Admin peer exception", async () => {
    const tSa = await insertUser(`t-sa-${runId}@example.com`, "SUPER_ADMIN");
    const tAdmin = await insertUser(`t-admin-${runId}@example.com`, "ADMIN");
    const tAdmin2 = await insertUser(`t-admin2-${runId}@example.com`, "ADMIN");
    const tStore = await insertUser(`t-store-${runId}@example.com`, "STORE_ADMIN");
    const tStore2 = await insertUser(`t-store2-${runId}@example.com`, "STORE_ADMIN");
    const tCust = await insertUser(`t-cust-${runId}@example.com`, "CUSTOMER");
    const tCust2 = await insertUser(`t-cust2-${runId}@example.com`, "CUSTOMER");
    const tCust3 = await insertUser(`t-cust3-${runId}@example.com`, "CUSTOMER");

    const sa = await loginAgent(ROOT, ROOT_PASS);
    const admin = await loginAgent(ADMIN_ACTOR, USER_PASS);
    const store = await loginAgent(STORE_ACTOR, USER_PASS);
    const del = (who: Actor, id: number) =>
      who.agent.delete(`/api/admin/users/${id}`).set("X-CSRF-Token", who.csrf);

    // (4) Super Admin removes Admin, Store Admin — and customers.
    expect((await del(sa, tAdmin)).status).toBe(200);
    expect((await del(sa, tStore)).status).toBe(200);
    expect((await del(sa, tCust)).status).toBe(200);
    // …and, since the owner's 2026-12-09 decision, a peer Super
    // Admin: two active Super Admins exist (root + t-sa), so the
    // removal proceeds, the target is tombstoned, and the survivor
    // is intact as the one remaining Super Admin.
    expect(await activeSuperAdmins()).toBe(2);
    const saPeer = await del(sa, tSa);
    expect(saPeer.status, JSON.stringify(saPeer.body)).toBe(200);
    const [tSaRow] = await handle.pool.query(
      "SELECT deleted_at FROM users WHERE id = ?",
      [tSa],
    );
    expect((tSaRow as Array<{ deleted_at: Date | null }>)[0].deleted_at).not.toBeNull();
    expect(await activeSuperAdmins()).toBe(1);
    expect(await rolesOf(ROOT)).toContain("SUPER_ADMIN");
    // The survivor can never be removed: the only Super Admin actor
    // left is the survivor themself, and self-removal is a conflict.
    expect((await del(sa, rootId)).status).toBe(409);

    // (5) Admin removes Store Admin — and customers…
    expect((await del(admin, tStore2)).status).toBe(200);
    expect((await del(admin, tCust2)).status).toBe(200);
    // …but not a peer Admin, and not a Super Admin.
    expect((await del(admin, tAdmin2)).status).toBe(403);
    expect((await del(admin, rootId)).status).toBe(403);
    // Self-removal is a conflict, whoever asks.
    const [adminRow] = await handle.pool.query(
      "SELECT id FROM users WHERE email_normalized = ?",
      [ADMIN_ACTOR],
    );
    const self = await del(admin, (adminRow as Array<{ id: number }>)[0].id);
    expect(self.status, JSON.stringify(self.body)).toBe(409);

    // Store Admin holds no users.manage: refused at the gate.
    expect((await del(store, tCust3)).status).toBe(403);
  }, 240000);

  it("role change is not a backdoor — Admin has no roles.manage; SA peer demotion follows the 2026-12-09 exception", async () => {
    const tSaPeer = await insertUser(`rc-sa-${runId}@example.com`, "SUPER_ADMIN");
    const tAdmin = await insertUser(`rc-admin-${runId}@example.com`, "ADMIN");
    const sa = await loginAgent(ROOT, ROOT_PASS);
    const admin = await loginAgent(ADMIN_ACTOR, USER_PASS);
    const put = (
      who: Actor,
      id: number,
      role: string,
    ) =>
      who.agent
        .put(`/api/admin/users/${id}/roles`)
        .set("X-CSRF-Token", who.csrf)
        .send({ role });

    // Role assignment stays Super Admin-only: an Admin's attempt is
    // refused at the permission layer, whatever the target.
    const adminTry = await put(admin, tAdmin, "STORE_ADMIN");
    expect(adminTry.status, JSON.stringify(adminTry.body)).toBe(403);

    // Peer exception (owner decision 2026-12-09): a Super Admin CAN
    // demote another Super Admin while at least one other active
    // Super Admin remains — root + rc-sa are the two active Super
    // Admins here, so the demotion succeeds.
    expect(await activeSuperAdmins()).toBe(2);
    const peerTry = await put(sa, tSaPeer, "STORE_ADMIN");
    expect(peerTry.status, JSON.stringify(peerTry.body)).toBe(200);
    expect(await rolesOf(`rc-sa-${runId}@example.com`)).toContain("STORE_ADMIN");
    expect(await rolesOf(`rc-sa-${runId}@example.com`)).not.toContain("SUPER_ADMIN");
    expect(await activeSuperAdmins()).toBe(1);

    // Self-demotion gets no exception: root cannot change their own
    // role even though a peer's would now be allowed.
    const selfTry = await put(sa, rootId, "ADMIN");
    expect(selfTry.status, JSON.stringify(selfTry.body)).toBe(403);
    expect(JSON.stringify(selfTry.body)).toContain("at or above your own");
    expect(await rolesOf(ROOT)).toContain("SUPER_ADMIN");

    // Below-rank changes still work exactly as before.
    const below = await put(sa, tAdmin, "STORE_ADMIN");
    expect(below.status, JSON.stringify(below.body)).toBe(200);
    expect(await rolesOf(`rc-admin-${runId}@example.com`)).toContain("STORE_ADMIN");
    expect(await rolesOf(`rc-admin-${runId}@example.com`)).not.toContain("ADMIN");
  }, 240000);

  it("6-7: re-invite after removal works for SA (Admin, then Store) and Admin (Store)", async () => {
    const sa = await loginAgent(ROOT, ROOT_PASS);
    const admin = await loginAgent(ADMIN_ACTOR, USER_PASS);

    async function inviteAcceptLogin(
      who: Actor,
      email: string,
      role: string,
      pass: string,
    ): Promise<number> {
      // Snapshot the mailbox first: a re-invited address already has
      // mail from its first invitation in the box, and the search must
      // not hand back that invitation's (consumed) token.
      const mailBefore = new Set(mailboxFiles());
      const created = await who.agent
        .post("/api/admin/invitations")
        .set("X-CSRF-Token", who.csrf)
        .send({ email, role });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const token = await invitationTokenFor(email, mailBefore);
      const accepted = await request(app)
        .post("/api/auth/invitations/accept")
        .send({ token, name: `User ${email}`, password: pass });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
      const userId = accepted.body.userId as number;
      await enrolAgent(email, pass);
      return userId;
    }

    // (6) Super Admin: invite as ADMIN → accept → remove → re-invite
    // the same address as STORE_ADMIN → accept → sign-in works and
    // the account holds exactly the new role.
    const re1 = `re1-${runId}@example.com`;
    const re1First = await inviteAcceptLogin(sa, re1, "ADMIN", "re1-password-123");
    expect(await rolesOf(re1)).toContain("ADMIN");
    const delRe1 = await sa.agent
      .delete(`/api/admin/users/${re1First}`)
      .set("X-CSRF-Token", sa.csrf);
    expect(delRe1.status, JSON.stringify(delRe1.body)).toBe(200);
    // The removed account's credentials are dead.
    const deadLogin = await request(app)
      .post("/api/auth/login")
      .send({ email: re1, password: "re1-password-123" });
    expect(deadLogin.status).toBeGreaterThanOrEqual(400);
    const re1Second = await inviteAcceptLogin(sa, re1, "STORE_ADMIN", "re1-password-456");
    expect(re1Second).not.toBe(re1First);
    expect(await rolesOf(re1)).toContain("STORE_ADMIN");
    expect(await rolesOf(re1)).not.toContain("ADMIN");

    // (7) Admin: invite as STORE_ADMIN → accept → remove → re-invite
    // the same address → accept → sign-in works with the role.
    const re2 = `re2-${runId}@example.com`;
    const re2First = await inviteAcceptLogin(admin, re2, "STORE_ADMIN", "re2-password-123");
    expect(await rolesOf(re2)).toContain("STORE_ADMIN");
    const delRe2 = await admin.agent
      .delete(`/api/admin/users/${re2First}`)
      .set("X-CSRF-Token", admin.csrf);
    expect(delRe2.status, JSON.stringify(delRe2.body)).toBe(200);
    const re2Second = await inviteAcceptLogin(admin, re2, "STORE_ADMIN", "re2-password-456");
    expect(re2Second).not.toBe(re2First);
    expect(await rolesOf(re2)).toContain("STORE_ADMIN");
  }, 300000);

  it("8: Super Admin cap end to end — 4th refused at invite and at acceptance; Admin/Store counts unlimited", async () => {
    const sa = await loginAgent(ROOT, ROOT_PASS);
    // Seats in use: root alone. The remove/role-change matrices
    // above consumed their peer Super Admins (peer removal and peer
    // demotion are allowed since the owner's 2026-12-09 decision),
    // so this test first fills the other two seats directly,
    // reaching the cap of 3.
    expect(await activeSuperAdmins()).toBe(1);
    await insertUser(`cap-sa2-${runId}@example.com`, "SUPER_ADMIN");
    await insertUser(`cap-sa3-${runId}@example.com`, "SUPER_ADMIN");
    expect(await activeSuperAdmins()).toBe(3);

    // A 4th Super Admin invitation is refused at creation.
    const invite4 = await sa.agent
      .post("/api/admin/invitations")
      .set("X-CSRF-Token", sa.csrf)
      .send({ email: `cap4-${runId}@example.com`, role: "SUPER_ADMIN" });
    expect(invite4.status, JSON.stringify(invite4.body)).toBe(409);

    // Admin and Store Admin counts are unlimited: several more of
    // each are invited and accepted without any cap engaging.
    for (let i = 1; i <= 3; i++) {
      for (const role of ["ADMIN", "STORE_ADMIN"] as const) {
        const email = `many-${role.toLowerCase()}-${i}-${runId}@example.com`;
        const created = await sa.agent
          .post("/api/admin/invitations")
          .set("X-CSRF-Token", sa.csrf)
          .send({ email, role });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const token = await invitationTokenFor(email);
        const accepted = await request(app)
          .post("/api/auth/invitations/accept")
          .send({ token, name: `User ${email}`, password: "many-password-123" });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
        expect(await rolesOf(email)).toContain(role);
      }
    }
    expect(await activeSuperAdmins()).toBe(3);
  }, 300000);

  it("8b: acceptance re-checks the cap — an invitation created under the cap cannot be accepted over it", async () => {
    // Fresh sequence in this suite's database would need a free seat;
    // seats are full (3), so this case drives the acceptance guard the
    // other way: a pending Super Admin invitation cannot exist over
    // the cap — creation refuses (proven above) — and a directly
    // inserted pending invitation (the state a race or a promotion
    // between invite and acceptance produces) is refused at
    // acceptance WITHOUT being consumed.
    const email = `capaccept-${runId}@example.com`;
    const token = `matrix-cap-token-${runId}`;
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    const [ins] = await handle.pool.query(
      "INSERT INTO invitations (email, email_normalized, role_id, token_hash, invited_by, expires_at) SELECT ?, ?, id, ?, ?, DATE_ADD(NOW(3), INTERVAL 72 HOUR) FROM roles WHERE code = 'SUPER_ADMIN'",
      [email, email, tokenHash, rootId],
    );
    const invitationId = (ins as { insertId: number }).insertId;

    const accepted = await request(app)
      .post("/api/auth/invitations/accept")
      .send({ token, name: "Cap Acceptee", password: "cap-accept-pass-1" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(409);
    expect(JSON.stringify(accepted.body)).toContain("Super Admin limit (3)");

    const [rows] = await handle.pool.query(
      "SELECT accepted_at, accepted_user_id FROM invitations WHERE id = ?",
      [invitationId],
    );
    const row = (rows as Array<{ accepted_at: Date | null; accepted_user_id: number | null }>)[0];
    expect(row.accepted_at).toBeNull();
    expect(row.accepted_user_id).toBeNull();
    expect(await rolesOf(email)).toHaveLength(0);
  }, 120000);
});
