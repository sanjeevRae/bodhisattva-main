/**
 * Roles baseline repair suite (integration) — the owner's live report
 * of 2026-12-08: inviting an Admin from the production admin failed
 * with "Roles are not initialised. Run the database seed first."
 * while the rest of the Users screen kept working.
 *
 * Root cause: the four base roles, the permission catalogue and the
 * role→permission matrix exist ONLY as seed data — no migration ever
 * created them. A database that was migrated but never (fully)
 * seeded, or that lost individual rows (partial restore, hand
 * cleanup), has a roles table with SOME rows: reads and logins keep
 * working for the roles that exist, but inviting or assigning a role
 * whose row is missing throws the 503. Migration 0031 is the durable
 * fix (the 0021 blanket-repair pattern): it re-inserts the baseline
 * from the same source of truth as the seed, idempotently.
 *
 * This suite reproduces the exact live state (SUPER_ADMIN row
 * present, ADMIN row missing), proves the 503, applies migration
 * 0031's SQL the way production will receive it, and proves invites
 * and role assignment work again — including the ADMIN
 * user-management grants 0031 delivers.
 *
 * Service-level (fabricated actors, like the cap suite); own
 * database (bodhisattva_test_rolesrepair). INTEGRATION_DB=1.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "@bodhisattva/shared/errors";
import { loadConfig, type AppConfig } from "../src/config/env.js";
import { createDatabase, type Database, type DatabaseHandle } from "../src/database/client.js";
import type { AuthContext } from "../src/middleware/authorization.js";
import {
  createInvitation,
  type InvitationsDeps,
} from "../src/modules/invitations/invitations.service.js";
import { assignRole, type RolesDeps } from "../src/modules/roles/roles.service.js";
import { hashPassword } from "../src/utils/password.js";
import { testEnv } from "./helpers.js";

const RUN = process.env.INTEGRATION_DB === "1";
const serverDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const DB_NAME = "bodhisattva_test_rolesrepair";
const DB_URL = `mysql://${process.env.DB_USER ?? "bodhisattva"}:${
  process.env.DB_PASSWORD ?? ""
}@127.0.0.1:3306/${DB_NAME}`;
const ROOT_EMAIL = "repair-root@example.com";
const TARGET_EMAIL = "repair-target@example.com";

describe.skipIf(!RUN)("roles baseline repair (integration)", () => {
  let config: AppConfig;
  let handle: DatabaseHandle;
  let db: Database;
  let rootId = 0;
  let targetId = 0;

  function rootActor(): AuthContext {
    return {
      userId: rootId,
      sessionId: 0,
      authLevel: "full",
      roles: ["SUPER_ADMIN"],
      isAdmin: true,
      email: ROOT_EMAIL,
      fullName: "Repair Root",
      stepUpAt: new Date(),
    };
  }

  async function roleCodes(): Promise<string[]> {
    const [rows] = await handle.pool.query("SELECT code FROM roles ORDER BY code");
    return (rows as Array<{ code: string }>).map((r) => r.code);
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
    db = handle.db;
    await handle.ping();

    execFileSync("npx", ["tsx", "src/database/migrate.ts"], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: DB_URL },
      encoding: "utf8",
    });
    const pool = handle.pool;
    await pool.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const table of ["user_roles", "user_sessions", "invitations", "audit_logs", "rate_limits", "users"]) {
      await pool.query(`DELETE FROM \`${table}\``);
    }
    await pool.query("SET FOREIGN_KEY_CHECKS = 1");
    execFileSync("npx", ["tsx", "src/database/seed.ts"], {
      cwd: serverDir,
      env: { ...process.env, DATABASE_URL: DB_URL },
      encoding: "utf8",
    });

    // Root Super Admin + a plain target user, created directly.
    const hash = await hashPassword("repair-password-1");
    const [rootIns] = await pool.query(
      "INSERT INTO users (full_name, email, email_normalized, password_hash, status, email_verified_at) VALUES ('Repair Root', ?, ?, ?, 'ACTIVE', NOW(3))",
      [ROOT_EMAIL, ROOT_EMAIL, hash],
    );
    rootId = (rootIns as { insertId: number }).insertId;
    await pool.query(
      "INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = 'SUPER_ADMIN'",
      [rootId],
    );
    const [targetIns] = await pool.query(
      "INSERT INTO users (full_name, email, email_normalized, password_hash, status, email_verified_at) VALUES ('Repair Target', ?, ?, ?, 'ACTIVE', NOW(3))",
      [TARGET_EMAIL, TARGET_EMAIL, hash],
    );
    targetId = (targetIns as { insertId: number }).insertId;
    await pool.query(
      "INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = 'CUSTOMER'",
      [targetId],
    );
  }, 240000);

  afterAll(async () => {
    await handle.close();
  });

  it("reproduces the live failure, then migration 0031 repairs it", async () => {
    const invitationsDeps: InvitationsDeps = { db, config };
    const rolesDeps: RolesDeps = { db, config };
    expect(await roleCodes()).toEqual(["ADMIN", "CUSTOMER", "STORE_ADMIN", "SUPER_ADMIN"]);

    // Recreate the live state: the ADMIN role row (and its grants)
    // is missing while SUPER_ADMIN exists — reads/logins for existing
    // roles keep working, but inviting an Admin hits the 503.
    await handle.pool.query("DELETE FROM role_permissions WHERE role_id = (SELECT id FROM roles WHERE code = 'ADMIN')");
    await handle.pool.query("DELETE FROM roles WHERE code = 'ADMIN'");
    expect(await roleCodes()).toEqual(["CUSTOMER", "STORE_ADMIN", "SUPER_ADMIN"]);

    const inviteErr = await createInvitation(
      invitationsDeps,
      rootActor(),
      { email: "repair-invitee@example.com", role: "ADMIN" },
      {},
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(inviteErr).toBeInstanceOf(AppError);
    expect((inviteErr as AppError).httpStatus).toBe(503);
    expect((inviteErr as AppError).message).toContain("Roles are not initialised");

    const assignErr = await assignRole(
      rolesDeps,
      rootActor(),
      targetId,
      "ADMIN",
      {},
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(assignErr).toBeInstanceOf(AppError);
    expect((assignErr as AppError).httpStatus).toBe(503);
    expect((assignErr as AppError).message).toContain("Roles are not initialised");

    // Apply migration 0031 exactly as production receives it.
    const sql = readFileSync(
      path.join(serverDir, "drizzle/migrations/0031_roles_baseline_and_admin_user_management.sql"),
      "utf8",
    );
    const statements = sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const statement of statements) {
      await handle.pool.query(statement);
    }
    // Idempotent: a second application changes nothing and errors not.
    for (const statement of statements) {
      await handle.pool.query(statement);
    }

    expect(await roleCodes()).toEqual(["ADMIN", "CUSTOMER", "STORE_ADMIN", "SUPER_ADMIN"]);

    // Invites work again for every administrative role…
    for (const role of ["SUPER_ADMIN", "ADMIN", "STORE_ADMIN"] as const) {
      if (role === "SUPER_ADMIN") continue; // seat bookkeeping: root is the only SA; one pending SA invite is fine too — keep it simple and cover SA below
      const view = await createInvitation(
        invitationsDeps,
        rootActor(),
        { email: `repair-invitee-${role.toLowerCase()}@example.com`, role },
        {},
      );
      expect(view.status).toBe("PENDING");
      expect(view.role).toBe(role);
    }
    const saView = await createInvitation(
      invitationsDeps,
      rootActor(),
      { email: "repair-invitee-super@example.com", role: "SUPER_ADMIN" },
      {},
    );
    expect(saView.status).toBe("PENDING");

    // …role assignment works again (the twin throw site)…
    const assigned = await assignRole(rolesDeps, rootActor(), targetId, "ADMIN", {});
    expect(assigned.changed).toBe(true);

    // …and the ADMIN role now carries the 2026-12-08 user-management
    // grants on this previously-broken database.
    const [grants] = await handle.pool.query(
      "SELECT p.code AS code FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id WHERE r.code = 'ADMIN'",
    );
    const codes = (grants as Array<{ code: string }>).map((g) => g.code);
    for (const expected of ["roles.read", "users.manage", "invitations.create", "invitations.read", "invitations.revoke"]) {
      expect(codes).toContain(expected);
    }
    expect(codes).not.toContain("roles.manage");
  }, 240000);
});
