/**
 * User deletion suite (integration) — DELETE /api/admin/users/:userId.
 *
 * Owner request 2026-11-26 ("add the delete button; delete the user
 * account from the system"), plan reviewed by ChatGPT Thinking (8.2)
 * and Gemini (8.5), both "proceed with changes". Deletion is a
 * tombstone + pseudonymization (hard delete is blocked by ON DELETE
 * RESTRICT across the identity/order graph, and order history must
 * survive). This suite proves, against a real MariaDB:
 *   1. the full effect: directory exclusion, tombstoned + anonymized
 *      row, roles / verification codes / reset tokens / cart / saved
 *      addresses gone, pending invitations in both directions revoked,
 *      an audit row that carries neither the address nor a hash of it,
 *      the old credentials refused at login, and the freed email
 *      registrable again;
 *   2. the guards (owner user-management rules, 2026-12-08; peer
 *      exception added 2026-12-09): self-delete 409; removal is
 *      strictly-below-rank — an ADMIN removes a STORE_ADMIN (200) but
 *      not a peer ADMIN or a SUPER_ADMIN (403), a SUPER_ADMIN removes
 *      an ADMIN (200), and a SUPER_ADMIN may also remove a peer
 *      SUPER_ADMIN while another active Super Admin remains (200,
 *      tombstone + survivor asserted); a STORE_ADMIN (no
 *      users.manage grant) is refused at the permission layer (403);
 *   3. the deleted admin's live session dies with the account;
 *   4. the step-up gate (403 when stale, 200 after step-up) and 404 on
 *      a second delete of the same account.
 *
 * Guarded by INTEGRATION_DB=1; own database (bodhisattva_test_users).
 */
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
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
const DB_NAME = "bodhisattva_test_users";
const MAILBOX = "/tmp/mailbox";
const runId = Date.now().toString(36);
const ROOT = `root-${runId}@example.com`;
const VICTIM = `victim-${runId}@example.com`;
const ADMIN2 = `admin2-${runId}@example.com`;
const PEER_ADMIN = `peeradmin-${runId}@example.com`;
const SA_PEER = `sapeer-${runId}@example.com`;
const STORE = `store-${runId}@example.com`;
const VICTIM_ADMIN = `vadmin-${runId}@example.com`;
const STORE_ACTOR = `sactor-${runId}@example.com`;
const STEPUP_TARGET = `stepup-${runId}@example.com`;
const STEPUP2_TARGET = `stepup2-${runId}@example.com`;
const BY_VICTIM_INVITEE = `byvictim-${runId}@example.com`;
const ROOT_PASS = "root-password-123";
const USER_PASS = "user-password-123";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function nextTotpStep() {
  const msIntoStep = Date.now() % 30000;
  await sleep(30000 - msIntoStep + 400);
}

/** TOTP code for an arbitrary instant (test 5 needs the neighbours of
 *  the current step to pick a guaranteed-wrong code). */
function totpAt(secretBase32: string, epochMs: number): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of secretBase32.replace(/=+$/, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const counter = Math.floor(epochMs / 30000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1000000).padStart(6, "0");
}

function decodeQuotedPrintable(raw: string): string {
  return raw
    .replace(/=\r\n/g, "")
    .replace(/=\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
}
function mailboxTexts(): string[] {
  try {
    return readdirSync(MAILBOX)
      .filter((f) => f.endsWith(".eml"))
      .sort()
      .map((f) => decodeQuotedPrintable(readFileSync(path.join(MAILBOX, f), "utf8")));
  } catch {
    return [];
  }
}
async function waitForMail(
  predicate: (text: string) => boolean,
  timeoutMs = 20000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = mailboxTexts().find(predicate);
    if (hit) return hit;
    await sleep(250);
  }
  throw new Error("timed out waiting for expected mail in /tmp/mailbox");
}

describe.skipIf(!RUN)("user deletion (integration)", () => {
  let config: AppConfig;
  let handle: DatabaseHandle;
  let app: ReturnType<typeof createApp>;
  let secret = "";
  let rootId = 0;
  let victimId = 0;
  let admin2Id = 0;
  let peerAdminId = 0;
  let saPeerId = 0;
  let storeId = 0;
  let victimAdminId = 0;
  let stepupTargetId = 0;
  let stepup2TargetId = 0;
  let storeActorId = 0;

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

  async function enrolAgent(email: string, pass: string) {
    const agent = request.agent(app);
    const login = await agent.post("/api/auth/login").send({ email, password: pass });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const csrf = login.body.csrfToken as string;
    let userSecret = "";
    if (login.body.authLevel !== "full") {
      if (login.body.authLevel === "enrolment_required") {
        const enrol = await agent.post("/api/auth/mfa/enrol").set("X-CSRF-Token", csrf).send({});
        expect(enrol.status).toBe(200);
        userSecret = enrol.body.secret as string;
        const confirm = await agent
          .post("/api/auth/mfa/confirm")
          .set("X-CSRF-Token", csrf)
          .send({ code: authenticator.generate(userSecret) });
        expect(confirm.status).toBe(200);
      }
    }
    return { agent, csrf, userSecret, userId: login.body.user.id as number };
  }

  async function countRows(sql: string, params: unknown[]): Promise<number> {
    const [rows] = await handle.pool.query(sql, params);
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
    const pool = handle.pool;
    await pool.query("DELETE FROM cart_items");
    await pool.query("DELETE FROM carts");
    await pool.query("DELETE FROM customer_addresses");
    await pool.query("DELETE FROM user_roles");
    await pool.query("DELETE FROM user_sessions");
    await pool.query("DELETE FROM email_verification_codes");
    await pool.query("DELETE FROM password_reset_tokens");
    await pool.query("DELETE FROM invitations");
    await pool.query("DELETE FROM mfa_recovery_codes");
    await pool.query("DELETE FROM mfa_credentials");
    await pool.query("DELETE FROM audit_logs");
    await pool.query("DELETE FROM rate_limits");
    await pool.query("DELETE FROM users");

    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "test",
      DB_HOST: "127.0.0.1",
      DB_PORT: "3306",
      DB_NAME,
      BOOTSTRAP_SUPER_ADMIN_EMAIL: ROOT,
      BOOTSTRAP_SUPER_ADMIN_NAME: "Root Admin",
      BOOTSTRAP_SUPER_ADMIN_PASSWORD: ROOT_PASS,
      DATABASE_URL: `mysql://${process.env.DB_USER}:${process.env.DB_PASSWORD}@127.0.0.1:3306/${DB_NAME}`,
    };
    execFileSync("npx", ["tsx", "src/cli/bootstrap-super-admin.ts"], {
      cwd: serverDir,
      env: cliEnv,
      encoding: "utf8",
    });
    const [rootRows] = await pool.query("SELECT id FROM users WHERE email_normalized = ?", [ROOT]);
    rootId = (rootRows as Array<{ id: number }>)[0].id;

    victimId = await insertUser(VICTIM, "CUSTOMER");
    admin2Id = await insertUser(ADMIN2, "CUSTOMER");
    peerAdminId = await insertUser(PEER_ADMIN, "CUSTOMER");
    saPeerId = await insertUser(SA_PEER, "CUSTOMER");
    storeId = await insertUser(STORE, "STORE_ADMIN");
    victimAdminId = await insertUser(VICTIM_ADMIN, "STORE_ADMIN");
    storeActorId = await insertUser(STORE_ACTOR, "STORE_ADMIN");
    stepupTargetId = await insertUser(STEPUP_TARGET, "CUSTOMER");
    stepup2TargetId = await insertUser(STEPUP2_TARGET, "CUSTOMER");

    // Victim's personal-data footprint.
    await pool.query("INSERT INTO carts (user_id) VALUES (?)", [victimId]);
    await pool.query(
      "INSERT INTO customer_addresses (user_id, recipient_name, phone, address_line, city) VALUES (?, 'Victim Person', '+9779800000000', '1 Test Marg', 'Kathmandu')",
      [victimId],
    );
    await pool.query(
      "INSERT INTO email_verification_codes (user_id, code_hmac, expires_at) VALUES (?, ?, DATE_ADD(NOW(3), INTERVAL 10 MINUTE))",
      [victimId, "a".repeat(64)],
    );
    await pool.query(
      "INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(3), INTERVAL 10 MINUTE))",
      [victimId, "b".repeat(64)],
    );
    const hash1 = createHash("sha256").update("fixture-token-one", "utf8").digest("hex");
    const hash2 = createHash("sha256").update("fixture-token-two", "utf8").digest("hex");
    await pool.query(
      "INSERT INTO invitations (email, email_normalized, role_id, token_hash, invited_by, expires_at) SELECT ?, ?, id, ?, ?, DATE_ADD(NOW(3), INTERVAL 72 HOUR) FROM roles WHERE code = 'STORE_ADMIN'",
      [VICTIM, VICTIM, hash1, rootId],
    );
    await pool.query(
      "INSERT INTO invitations (email, email_normalized, role_id, token_hash, invited_by, expires_at) SELECT ?, ?, id, ?, ?, DATE_ADD(NOW(3), INTERVAL 72 HOUR) FROM roles WHERE code = 'STORE_ADMIN'",
      [BY_VICTIM_INVITEE, BY_VICTIM_INVITEE, hash2, victimId],
    );

    app = createApp({ config, database: handle, logger: pino({ level: "silent" }) });

    // Root enrols MFA once; `secret` serves every root session below.
    const root = await enrolAgent(ROOT, ROOT_PASS);
    secret = root.userSecret;
  }, 180000);

  afterAll(async () => {
    await handle.close();
  });

  async function rootAgent() {
    const agent = request.agent(app);
    const login = await agent.post("/api/auth/login").send({ email: ROOT, password: ROOT_PASS });
    expect(login.status).toBe(200);
    const csrf = login.body.csrfToken as string;
    if (login.body.authLevel !== "full") {
      await nextTotpStep();
      const verify = await agent
        .post("/api/auth/mfa/verify")
        .set("X-CSRF-Token", csrf)
        .send({ code: authenticator.generate(secret) });
      expect(verify.status).toBe(200);
    }
    return { agent, csrf };
  }

  it("1: full deletion effect — tombstone, cleanup, audit without PII, email freed", async () => {
    const { agent, csrf } = await rootAgent();

    const del = await agent
      .delete(`/api/admin/users/${victimId}`)
      .set("X-CSRF-Token", csrf);
    expect(del.status, JSON.stringify(del.body)).toBe(200);

    const list = await agent.get("/api/admin/users?page=1&pageSize=100");
    expect(
      (list.body.items as Array<{ id: number }>).some((u) => u.id === victimId),
    ).toBe(false);

    const [rows] = await handle.pool.query(
      "SELECT email, email_normalized, full_name, phone, password_hash, status, deleted_at FROM users WHERE id = ?",
      [victimId],
    );
    const row = (
      rows as Array<{
        email: string;
        email_normalized: string;
        full_name: string;
        phone: string | null;
        password_hash: string | null;
        status: string;
        deleted_at: Date | null;
      }>
    )[0];
    expect(row.email).toBe(`deleted-${victimId}@deleted.invalid`);
    expect(row.email_normalized).toBe(`deleted-${victimId}@deleted.invalid`);
    expect(row.full_name).toBe("Deleted user");
    expect(row.phone).toBeNull();
    expect(row.password_hash).toBeNull();
    expect(row.status).toBe("DEACTIVATED");
    expect(row.deleted_at).not.toBeNull();

    expect(await countRows("SELECT COUNT(*) AS c FROM user_roles WHERE user_id = ?", [victimId])).toBe(0);
    expect(await countRows("SELECT COUNT(*) AS c FROM carts WHERE user_id = ?", [victimId])).toBe(0);
    expect(await countRows("SELECT COUNT(*) AS c FROM customer_addresses WHERE user_id = ?", [victimId])).toBe(0);
    expect(await countRows("SELECT COUNT(*) AS c FROM email_verification_codes WHERE user_id = ?", [victimId])).toBe(0);
    expect(await countRows("SELECT COUNT(*) AS c FROM password_reset_tokens WHERE user_id = ?", [victimId])).toBe(0);
    expect(
      await countRows(
        "SELECT COUNT(*) AS c FROM invitations WHERE revoked_at IS NULL AND (invited_by = ? OR email_normalized = ?)",
        [victimId, VICTIM],
      ),
    ).toBe(0);

    const [audit] = await handle.pool.query(
      "SELECT metadata FROM audit_logs WHERE action = 'admin.users.delete' AND target_id = ?",
      [victimId],
    );
    const auditRows = audit as Array<{ metadata: string }>;
    expect(auditRows).toHaveLength(1);
    const metadata = typeof auditRows[0].metadata === "string" ? auditRows[0].metadata : JSON.stringify(auditRows[0].metadata);
    // The audit trail keeps attribution (actor, target id, prior roles
    // and status) but NOT the address — and not a hash of it either:
    // an unsalted hash of a low-entropy email is reversible by
    // guessing (post-implementation review, ChatGPT 9.0/10).
    expect(metadata).not.toContain(VICTIM);
    expect(metadata).not.toContain(
      createHash("sha256").update(VICTIM, "utf8").digest("hex"),
    );
    expect(metadata).toContain("CUSTOMER");

    // Old credentials are refused.
    const login = await request(app)
      .post("/api/auth/login")
      .send({ email: VICTIM, password: USER_PASS });
    expect(login.status).toBeGreaterThanOrEqual(400);

    // The freed address can register again and verify by emailed OTP.
    const cust = request.agent(app);
    const reg = await cust
      .post("/api/auth/register")
      .send({ name: "Victim Returns", email: VICTIM, password: USER_PASS, phone: "+9779812345678" });
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    const mail = await waitForMail(
      (t) => t.includes(VICTIM) && t.includes("verification code is:"),
    );
    const code = mail.match(/verification code is:\s*(\d{8})/)?.[1];
    expect(code).toBeTruthy();
    const verify = await cust
      .post("/api/auth/verify-email")
      .send({ email: VICTIM, code });
    expect(verify.status).toBe(200);
    expect(verify.body.verified).toBe(true);
  }, 180000);

  it("2: guards — self-delete 409; removal is strictly-below-rank with the Super Admin peer exception (owner rules 2026-12-08, amended 2026-12-09)", async () => {
    const { agent, csrf } = await rootAgent();

    const self = await agent.delete(`/api/admin/users/${rootId}`).set("X-CSRF-Token", csrf);
    expect(self.status, JSON.stringify(self.body)).toBe(409);

    // Root creates the cast: a second ADMIN and a second SUPER_ADMIN.
    const promote = await agent
      .put(`/api/admin/users/${admin2Id}/roles`)
      .set("X-CSRF-Token", csrf)
      .send({ role: "ADMIN" });
    expect(promote.status).toBe(200);
    const promotePeer = await agent
      .put(`/api/admin/users/${peerAdminId}/roles`)
      .set("X-CSRF-Token", csrf)
      .send({ role: "ADMIN" });
    expect(promotePeer.status, JSON.stringify(promotePeer.body)).toBe(200);
    const promoteSaPeer = await agent
      .put(`/api/admin/users/${saPeerId}/roles`)
      .set("X-CSRF-Token", csrf)
      .send({ role: "SUPER_ADMIN" });
    expect(promoteSaPeer.status, JSON.stringify(promoteSaPeer.body)).toBe(200);

    const admin2 = await enrolAgent(ADMIN2, USER_PASS);
    // An ADMIN cannot remove a higher-ranked account (the Super Admin)…
    const up = await admin2.agent
      .delete(`/api/admin/users/${rootId}`)
      .set("X-CSRF-Token", admin2.csrf);
    expect(up.status, JSON.stringify(up.body)).toBe(403);
    // …nor a peer ADMIN (removal is strictly-below-rank only)…
    const peer = await admin2.agent
      .delete(`/api/admin/users/${peerAdminId}`)
      .set("X-CSRF-Token", admin2.csrf);
    expect(peer.status, JSON.stringify(peer.body)).toBe(403);
    // …but CAN remove a STORE_ADMIN (requirement 5).
    const down = await admin2.agent
      .delete(`/api/admin/users/${storeId}`)
      .set("X-CSRF-Token", admin2.csrf);
    expect(down.status, JSON.stringify(down.body)).toBe(200);

    // A STORE_ADMIN actor is refused at the permission layer (the
    // matrix grants STORE_ADMIN no users.manage at all).
    const storeActor = await enrolAgent(STORE_ACTOR, USER_PASS);
    const storeTry = await storeActor.agent
      .delete(`/api/admin/users/${victimAdminId}`)
      .set("X-CSRF-Token", storeActor.csrf);
    expect(storeTry.status, JSON.stringify(storeTry.body)).toBe(403);
    expect(storeActorId).toBeGreaterThan(0);

    // A Super Admin CAN remove an ADMIN (requirement 4)…
    const delAdmin = await agent
      .delete(`/api/admin/users/${peerAdminId}`)
      .set("X-CSRF-Token", csrf);
    expect(delAdmin.status, JSON.stringify(delAdmin.body)).toBe(200);
    // …AND a peer SUPER_ADMIN (owner decision 2026-12-09): two active
    // Super Admins exist (root + saPeer), so root may remove the peer;
    // the in-transaction last-active guard passes because root
    // remains. The target is tombstoned and the survivor is intact.
    const delSa = await agent.delete(`/api/admin/users/${saPeerId}`).set("X-CSRF-Token", csrf);
    expect(delSa.status, JSON.stringify(delSa.body)).toBe(200);
    expect(
      await countRows("SELECT COUNT(*) AS c FROM users WHERE id = ? AND deleted_at IS NULL", [saPeerId]),
    ).toBe(0);
    expect(
      await countRows("SELECT COUNT(*) AS c FROM users WHERE id = ? AND deleted_at IS NULL", [rootId]),
    ).toBe(1);
    expect(
      await countRows(
        "SELECT COUNT(*) AS c FROM user_roles ur JOIN roles r ON r.id = ur.role_id JOIN users u ON u.id = ur.user_id WHERE r.code = 'SUPER_ADMIN' AND u.status = 'ACTIVE' AND u.deleted_at IS NULL",
        [],
      ),
    ).toBe(1);
  }, 180000);

  it("3: the deleted admin's live session dies with the account", async () => {
    const victim = await enrolAgent(VICTIM_ADMIN, USER_PASS);
    const before = await victim.agent.get("/api/auth/me");
    expect(before.status).toBe(200);
    expect(
      await countRows("SELECT COUNT(*) AS c FROM mfa_credentials WHERE user_id = ?", [victimAdminId]),
    ).toBeGreaterThan(0);

    const { agent, csrf } = await rootAgent();
    const del = await agent
      .delete(`/api/admin/users/${victimAdminId}`)
      .set("X-CSRF-Token", csrf);
    expect(del.status, JSON.stringify(del.body)).toBe(200);

    const after = await victim.agent.get("/api/auth/me");
    expect(after.status).toBe(401);
    expect(
      await countRows("SELECT COUNT(*) AS c FROM mfa_credentials WHERE user_id = ?", [victimAdminId]),
    ).toBe(0);
    expect(
      await countRows("SELECT COUNT(*) AS c FROM mfa_recovery_codes WHERE user_id = ?", [victimAdminId]),
    ).toBe(0);
  }, 180000);

  it("4: step-up gate, then success, then 404 on re-delete", async () => {
    const { agent, csrf } = await rootAgent();
    await handle.pool.query(
      "UPDATE user_sessions SET step_up_at = DATE_SUB(NOW(3), INTERVAL 31 MINUTE) WHERE revoked_at IS NULL",
    );

    const stale = await agent
      .delete(`/api/admin/users/${stepupTargetId}`)
      .set("X-CSRF-Token", csrf);
    expect(stale.status).toBe(403);
    expect(JSON.stringify(stale.body)).toContain("recent MFA verification");

    await nextTotpStep();
    const stepUp = await agent
      .post("/api/auth/mfa/step-up")
      .set("X-CSRF-Token", csrf)
      .send({ code: authenticator.generate(secret) });
    expect(stepUp.status).toBe(200);

    const del = await agent
      .delete(`/api/admin/users/${stepupTargetId}`)
      .set("X-CSRF-Token", csrf);
    expect(del.status, JSON.stringify(del.body)).toBe(200);

    const again = await agent
      .delete(`/api/admin/users/${stepupTargetId}`)
      .set("X-CSRF-Token", csrf);
    expect(again.status).toBe(404);
  }, 180000);

  it("5: a rejected step-up code is a 400 (never a 401) and the delete still completes", async () => {
    // The owner's live report (2026-12-08): the step-up modal accepted
    // a code, the user was NOT deleted, and no error was ever shown.
    // Cause: stepUpMfa reused the login flow's 401 UNAUTHENTICATED for
    // a bad/replayed code, and the admin SPA treats ANY 401 as
    // "session gone" — it dropped to the login screen, unmounting the
    // modal before its error could render and discarding the parked
    // delete. This test pins the fixed contract end to end.
    const { agent, csrf } = await rootAgent();
    await handle.pool.query(
      "UPDATE user_sessions SET step_up_at = DATE_SUB(NOW(3), INTERVAL 31 MINUTE) WHERE revoked_at IS NULL",
    );

    const stale = await agent
      .delete(`/api/admin/users/${stepup2TargetId}`)
      .set("X-CSRF-Token", csrf);
    expect(stale.status).toBe(403);
    expect(JSON.stringify(stale.body)).toContain("recent MFA verification");

    // Wrong code (guaranteed not to match the -1/0/+1 step window):
    // 400 VALIDATION_FAILED, and the session must survive it.
    const validCodes = new Set([
      totpAt(secret, Date.now() - 30000),
      totpAt(secret, Date.now()),
      totpAt(secret, Date.now() + 30000),
    ]);
    let wrongCode = "000000";
    while (validCodes.has(wrongCode)) {
      wrongCode = String(Number(wrongCode) + 1).padStart(6, "0");
    }
    const wrong = await agent
      .post("/api/auth/mfa/step-up")
      .set("X-CSRF-Token", csrf)
      .send({ code: wrongCode });
    expect(wrong.status, JSON.stringify(wrong.body)).toBe(400);
    expect(wrong.body.error.code).toBe("VALIDATION_FAILED");
    const meAfterWrong = await agent.get("/api/auth/me");
    expect(meAfterWrong.status).toBe(200);

    // A correct code succeeds; replaying the SAME code is rejected with
    // the same 400 (replay protection intact), session still alive.
    await nextTotpStep();
    const goodCode = authenticator.generate(secret);
    const good = await agent
      .post("/api/auth/mfa/step-up")
      .set("X-CSRF-Token", csrf)
      .send({ code: goodCode });
    expect(good.status, JSON.stringify(good.body)).toBe(200);
    const replay = await agent
      .post("/api/auth/mfa/step-up")
      .set("X-CSRF-Token", csrf)
      .send({ code: goodCode });
    expect(replay.status, JSON.stringify(replay.body)).toBe(400);
    expect(replay.body.error.code).toBe("VALIDATION_FAILED");
    const meAfterReplay = await agent.get("/api/auth/me");
    expect(meAfterReplay.status).toBe(200);

    // The successful step-up's stamp survived the failed attempts: the
    // delete the admin originally asked for now completes.
    const del = await agent
      .delete(`/api/admin/users/${stepup2TargetId}`)
      .set("X-CSRF-Token", csrf);
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    const list = await agent.get("/api/admin/users?page=1&pageSize=100");
    expect(
      (list.body.items as Array<{ id: number }>).some((u) => u.id === stepup2TargetId),
    ).toBe(false);
  }, 180000);
});
