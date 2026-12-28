/**
 * Phase 3 integration suite — the CMS exit gate.
 *
 * Runs the REAL app against a REAL MariaDB (`bodhisattva_test_cms`, kept
 * separate from the auth suite's database so the two files can run in
 * parallel) with the REAL seeded content. Exercises: public published
 * reads, draft isolation, preview tokens, publish, publish-failure
 * preservation, rollback, optimistic concurrency, draft revision binding
 * (a post-publish save carrying the published revision id is refused),
 * slug rules, media upload validation + serving + reference-blocked
 * delete, and an RBAC negative. Guarded by INTEGRATION_DB=1 like the
 * auth suite.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { authenticator } from "otplib";
import pino from "pino";
import sharp from "sharp";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type AppConfig } from "../src/config/env.js";
import { createDatabase, type DatabaseHandle } from "../src/database/client.js";
import { pages } from "../src/database/schema/index.js";
import { testEnv } from "./helpers.js";

const RUN = process.env.INTEGRATION_DB === "1";
const serverDir = path.dirname(fileURLToPath(import.meta.url)) + "/..";
const UPLOADS = "/tmp/cms-test-uploads";
const runId = Date.now().toString(36);
const ROOT_EMAIL = `cms-root-${runId}@example.com`;
const ROOT_PASSWORD = "cms-root-password-1";

interface DraftSection {
  type: string;
  isVisible?: boolean;
  config: Record<string, unknown>;
  design?: Record<string, unknown> | null;
}

function heroHeading(sections: DraftSection[]): string | undefined {
  const hero = sections.find((s) => s.type === "hero");
  const cfg = hero?.config ?? {};
  return (cfg.heading as string) ?? (cfg.headingLine1 as string);
}

function withHeroHeading(
  sections: DraftSection[],
  heading: string,
): DraftSection[] {
  return sections.map((s) => {
    if (s.type !== "hero") return s;
    const key = "heading" in s.config ? "heading" : "headingLine1";
    return { ...s, config: { ...s.config, [key]: heading } };
  });
}

describe.skipIf(!RUN)("Phase 3 CMS flows (integration)", () => {
  let config: AppConfig;
  let handle: DatabaseHandle;
  let app: ReturnType<typeof createApp>;
  const state: {
    admin?: ReturnType<typeof request.agent>;
    csrf?: string;
    museumId?: number;
    museumRevisionId?: number;
  } = {};

  beforeAll(async () => {
    rmSync(UPLOADS, { recursive: true, force: true });
    mkdirSync(UPLOADS, { recursive: true });
    const env = testEnv({
      NODE_ENV: "test",
      DB_HOST: process.env.DB_HOST ?? "127.0.0.1",
      DB_PORT: process.env.DB_PORT ?? "3306",
      DB_NAME: "bodhisattva_test_cms",
      DB_USER: process.env.DB_USER,
      DB_PASSWORD: process.env.DB_PASSWORD,
      DATABASE_URL: undefined,
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: "1025",
      APP_URL: "http://localhost:5173",
      UPLOAD_DIRECTORY: UPLOADS,
    });
    config = loadConfig(env);
    handle = createDatabase(config);
    await handle.ping();
    const pool = handle.pool;
    // Keep the seeded CMS content; wipe identity/runtime state only.
    await pool.query("DELETE FROM user_roles");
    await pool.query("DELETE FROM user_sessions");
    await pool.query("DELETE FROM invitations");
    await pool.query("DELETE FROM mfa_recovery_codes");
    await pool.query("DELETE FROM mfa_credentials");
    await pool.query("DELETE FROM audit_logs");
    await pool.query("DELETE FROM rate_limits");
    await pool.query("DELETE FROM preview_tokens");
    await pool.query("DELETE FROM media_assets");
    // CMS rows keep author references to users from earlier runs
    // (publish/rollback stamp updated_by) — clear them before the wipe.
    await pool.query("UPDATE pages SET created_by = NULL, updated_by = NULL");
    await pool.query("UPDATE page_revisions SET created_by = NULL");
    await pool.query("UPDATE site_settings SET updated_by = NULL");
    await pool.query("DELETE FROM users");
    app = createApp({
      config,
      database: handle,
      logger: pino({ level: "silent" }),
    });
  }, 60000);

  afterAll(async () => {
    await handle.close();
  });

  it("bootstraps a Super Admin and reaches a full MFA session", async () => {
    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "test",
      BOOTSTRAP_SUPER_ADMIN_EMAIL: ROOT_EMAIL,
      BOOTSTRAP_SUPER_ADMIN_NAME: "CMS Root",
      BOOTSTRAP_SUPER_ADMIN_PASSWORD: ROOT_PASSWORD,
      DATABASE_URL:
        "mysql://bodhisattva:bodhisattva_dev_pw@127.0.0.1:3306/bodhisattva_test_cms",
    };
    execFileSync("npx", ["tsx", "src/cli/bootstrap-super-admin.ts"], {
      cwd: serverDir,
      env: cliEnv,
      encoding: "utf8",
    });
    const admin = request.agent(app);
    const login = await admin
      .post("/api/auth/login")
      .send({ email: ROOT_EMAIL, password: ROOT_PASSWORD });
    expect(login.status).toBe(200);
    const pending = await admin.get("/api/auth/me");
    expect(pending.body.permissions).toEqual([]);
    const csrf = login.body.csrfToken as string;
    const enrol = await admin
      .post("/api/auth/mfa/enrol")
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(enrol.status).toBe(200);
    const confirm = await admin
      .post("/api/auth/mfa/confirm")
      .set("X-CSRF-Token", csrf)
      .send({ code: authenticator.generate(enrol.body.secret as string) });
    expect(confirm.status).toBe(200);
    const authenticated = await admin.get("/api/auth/me");
    expect(authenticated.body.permissions).toContain("cms.pages.update");
    state.admin = admin;
    state.csrf = csrf;
  }, 120000);

  it("serves the seeded published content publicly", async () => {
    const home = await request(app).get("/api/pages/home");
    expect(home.status).toBe(200);
    expect(home.body.sections.length).toBeGreaterThan(0);
    expect(home.body.sections[0].type).toBe("hero");
    const menu = await request(app).get("/api/menus/primary");
    expect(menu.status).toBe(200);
    expect(menu.body.items.length).toBeGreaterThan(0);
    const site = await request(app).get("/api/site");
    expect(site.status).toBe(200);
    expect(site.body.settings ?? site.body).toBeTruthy();
    const missing = await request(app).get("/api/pages/no-such-page");
    expect(missing.status).toBe(404);
  });

  it("keeps draft edits private until publish, then rolls back", async () => {
    const admin = state.admin!;
    const csrf = state.csrf!;
    const pagesList = await admin
      .get("/api/admin/pages")
      .set("X-CSRF-Token", csrf);
    expect(pagesList.status).toBe(200);
    const museum = (pagesList.body.items ?? pagesList.body).find(
      (p: { slug: string }) => p.slug === "museum",
    );
    expect(museum).toBeTruthy();
    state.museumId = museum.id;

    const before = await request(app).get("/api/pages/museum");
    const originalHeading = heroHeading(before.body.sections);
    expect(originalHeading).toBeTruthy();

    const draft = await admin
      .get(`/api/admin/pages/${museum.id}/draft`)
      .set("X-CSRF-Token", csrf);
    expect(draft.status).toBe(200);
    state.museumRevisionId = draft.body.revisionId;
    const edited = withHeroHeading(
      draft.body.sections as DraftSection[],
      `Edited ${runId}`,
    );
    const hero = edited.find((s) => s.type === "hero")!;
    const positions = { eyebrow: { desktop: { x: 2.25, y: -8 } } };
    hero.design = { ...hero.design, positions };
    const canvas = {
      background: "#ffffff", height: 60,
      layers: [{
        kind: "text", id: "first", text: "New exhibition", color: "#111111",
        fill: "#FFFFFF", size: 45, align: "left", href: "", bold: false,
        desktop: { x: 5, y: 8, w: 60, h: 30, angle: 12 },
        mobile: { x: 10, y: 20, w: 50, h: 20, angle: 0 },
      }],
    };
    edited.push({ type: "canvas", isVisible: true, config: canvas, design: null });
    const save = await admin
      .put(`/api/admin/pages/${museum.id}/draft`)
      .set("X-CSRF-Token", csrf)
      .send({
        expectedVersion: draft.body.version,
        revisionId: draft.body.revisionId,
        sections: edited,
      });
    expect(save.status).toBe(200);
    const reopened = await admin.get(`/api/admin/pages/${museum.id}/draft`);
    expect(reopened.body.sections.find((s: DraftSection) => s.type === "hero").design.positions).toEqual(positions);

    expect(reopened.body.sections.at(-1).config).toEqual(canvas);

    // Stale version → 409.
    const stale = await admin
      .put(`/api/admin/pages/${museum.id}/draft`)
      .set("X-CSRF-Token", csrf)
      .send({
        expectedVersion: draft.body.version,
        revisionId: draft.body.revisionId,
        sections: edited,
      });
    expect(stale.status).toBe(409);

    // Public still serves the original; preview shows the edit.
    const pubBefore = await request(app).get("/api/pages/museum");
    expect(heroHeading(pubBefore.body.sections)).toBe(originalHeading);
    const tokenRes = await admin
      .post(`/api/admin/pages/${museum.id}/preview-token`)
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(tokenRes.status).toBe(201);
    const preview = await request(app).get(
      `/api/pages/museum/preview?token=${tokenRes.body.token}`,
    );
    expect(preview.status).toBe(200);
    expect(preview.body.sections.at(-1).config).toEqual(canvas);
    expect(heroHeading(preview.body.sections)).toBe(`Edited ${runId}`);
    const badPreview = await request(app).get(
      "/api/pages/museum/preview?token=invalid-token-value",
    );
    expect(badPreview.status).toBe(404);

    // Publish → public flips; rollback → public restored.
    const publish = await admin
      .post(`/api/admin/pages/${museum.id}/publish`)
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(publish.status).toBe(200);
    const pubAfter = await request(app).get("/api/pages/museum");
    expect(pubAfter.body.sections.find((s: DraftSection) => s.type === "hero").design.positions).toEqual(positions);
    expect(pubAfter.body.sections.at(-1).config).toEqual(canvas);
    expect(heroHeading(pubAfter.body.sections)).toBe(`Edited ${runId}`);

    // Revision binding (Phase 4 review fix): a save carrying the
    // now-published revision id is refused — even with expectedVersion 1,
    // which is exactly what the fresh clone-on-edit draft created by an
    // unguarded save would carry. Before the fix, that coincidence let a
    // stale editor silently overwrite the new draft.
    const superseded = await admin
      .put(`/api/admin/pages/${museum.id}/draft`)
      .set("X-CSRF-Token", csrf)
      .send({
        expectedVersion: 1,
        revisionId: state.museumRevisionId,
        sections: edited,
      });
    expect(superseded.status).toBe(409);

    const revisions = await admin
      .get(`/api/admin/pages/${museum.id}/revisions`)
      .set("X-CSRF-Token", csrf);
    expect(revisions.status).toBe(200);
    const revList = (revisions.body.items ?? revisions.body) as {
      id: number;
      revisionNo?: number;
    }[];
    const original = revList.reduce((a, b) =>
      (a.revisionNo ?? a.id) <= (b.revisionNo ?? b.id) ? a : b,
    );
    const rollback = await admin
      .post(
        `/api/admin/pages/${museum.id}/rollback/${original.id}`,
      )
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(rollback.status).toBe(200);
    const pubRestored = await request(app).get("/api/pages/museum");
    expect(heroHeading(pubRestored.body.sections)).toBe(originalHeading);
  }, 120000);

  it("persists image placement through draft → publish, per usage", async () => {
    const admin = state.admin!;
    const csrf = state.csrf!;
    const pageId = state.museumId!;
    const placement = {
      fit: "cover",
      desktop: { x: 65, y: 40, zoom: 1.15 },
      mobile: { x: 70, y: 35, zoom: 1.3 },
    };

    const draft = await admin
      .get(`/api/admin/pages/${pageId}/draft`)
      .set("X-CSRF-Token", csrf);
    expect(draft.status).toBe(200);
    const sections = (draft.body.sections as DraftSection[]).map((s) => {
      if (s.type !== "hero") return s;
      const bg = s.config.backgroundImage as Record<string, unknown>;
      expect(bg?.url).toBeTruthy();
      return {
        ...s,
        config: { ...s.config, backgroundImage: { ...bg, placement } },
      };
    });
    const save = await admin
      .put(`/api/admin/pages/${pageId}/draft`)
      .set("X-CSRF-Token", csrf)
      .send({
        expectedVersion: draft.body.version,
        revisionId: draft.body.revisionId,
        sections,
      });
    expect(save.status).toBe(200);

    // Draft read-back carries the placement verbatim.
    const reread = await admin
      .get(`/api/admin/pages/${pageId}/draft`)
      .set("X-CSRF-Token", csrf);
    const draftHero = (reread.body.sections as DraftSection[]).find(
      (s) => s.type === "hero",
    );
    expect(
      (draftHero?.config.backgroundImage as any)?.placement,
    ).toEqual(placement);

    // Public still serves the un-placed image until publish.
    const pubBefore = await request(app).get("/api/pages/museum");
    const pubHeroBefore = (pubBefore.body.sections as DraftSection[]).find(
      (s) => s.type === "hero",
    );
    expect(
      (pubHeroBefore?.config.backgroundImage as any)?.placement,
    ).toBeUndefined();

    const publish = await admin
      .post(`/api/admin/pages/${pageId}/publish`)
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(publish.status).toBe(200);
    const pubAfter = await request(app).get("/api/pages/museum");
    const pubHero = (pubAfter.body.sections as DraftSection[]).find(
      (s) => s.type === "hero",
    );
    expect((pubHero?.config.backgroundImage as any)?.placement).toEqual(
      placement,
    );

    // Per-usage isolation: the SAME image URL placed in another page's
    // section keeps its own placement — the museum hero's is untouched.
    const heroUrl = (pubHero?.config.backgroundImage as any)?.url as string;
    const pages = await admin.get("/api/admin/pages").set("X-CSRF-Token", csrf);
    const foundation = (pages.body.items ?? pages.body).find(
      (p: any) => p.slug === "foundation",
    );
    expect(foundation).toBeTruthy();
    const secondPlacement = {
      fit: "contain",
      desktop: { x: 20, y: 80, zoom: 0.8 },
    };
    const fDraft = await admin
      .get(`/api/admin/pages/${foundation.id}/draft`)
      .set("X-CSRF-Token", csrf);
    let secondSeen = false;
    const fSections = (fDraft.body.sections as DraftSection[]).map((s) => {
      const img = s.config.image as Record<string, unknown> | undefined;
      if (secondSeen || !img || typeof img.url !== "string") return s;
      secondSeen = true;
      return {
        ...s,
        config: {
          ...s.config,
          image: { ...img, url: heroUrl, placement: secondPlacement },
        },
      };
    });
    expect(secondSeen).toBe(true);
    const fSave = await admin
      .put(`/api/admin/pages/${foundation.id}/draft`)
      .set("X-CSRF-Token", csrf)
      .send({
        expectedVersion: fDraft.body.version,
        revisionId: fDraft.body.revisionId,
        sections: fSections,
      });
    expect(fSave.status).toBe(200);
    const fPublish = await admin
      .post(`/api/admin/pages/${foundation.id}/publish`)
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(fPublish.status).toBe(200);
    const pubFoundation = await request(app).get("/api/pages/foundation");
    const pubSecond = (pubFoundation.body.sections as DraftSection[]).find(
      (s) => (s.config.image as any)?.placement,
    );
    expect((pubSecond?.config.image as any)?.url).toBe(heroUrl);
    expect((pubSecond?.config.image as any)?.placement).toEqual(secondPlacement);
    // …and the museum hero still carries placement A on the same URL.
    const pubMuseumAgain = await request(app).get("/api/pages/museum");
    const pubHeroAgain = (pubMuseumAgain.body.sections as DraftSection[]).find(
      (s) => s.type === "hero",
    );
    expect((pubHeroAgain?.config.backgroundImage as any)?.placement).toEqual(
      placement,
    );
    // Restore the foundation page to its seeded original.
    const fRevisions = await admin
      .get(`/api/admin/pages/${foundation.id}/revisions`)
      .set("X-CSRF-Token", csrf);
    const fRevList = (fRevisions.body.items ?? fRevisions.body) as {
      id: number;
      revisionNo?: number;
    }[];
    const fOriginal = fRevList.reduce((a, b) =>
      (a.revisionNo ?? a.id) <= (b.revisionNo ?? b.id) ? a : b,
    );
    const fRollback = await admin
      .post(`/api/admin/pages/${foundation.id}/rollback/${fOriginal.id}`)
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(fRollback.status).toBe(200);

    // An invalid placement is refused at draft save time.
    const badDraft = await admin
      .get(`/api/admin/pages/${pageId}/draft`)
      .set("X-CSRF-Token", csrf);
    const badSections = (badDraft.body.sections as DraftSection[]).map(
      (s) => {
        if (s.type !== "hero") return s;
        const bg = s.config.backgroundImage as Record<string, unknown>;
        return {
          ...s,
          config: {
            ...s.config,
            backgroundImage: {
              ...bg,
              placement: { desktop: { x: 140, y: 40, zoom: 1 } },
            },
          },
        };
      },
    );
    const badSave = await admin
      .put(`/api/admin/pages/${pageId}/draft`)
      .set("X-CSRF-Token", csrf)
      .send({
        expectedVersion: badDraft.body.version,
        revisionId: badDraft.body.revisionId,
        sections: badSections,
      });
    expect(badSave.status).toBe(400);

    // Restore: roll back to the earliest revision (the seeded original),
    // as the draft/publish test above does.
    const revisions = await admin
      .get(`/api/admin/pages/${pageId}/revisions`)
      .set("X-CSRF-Token", csrf);
    const revList = (revisions.body.items ?? revisions.body) as {
      id: number;
      revisionNo?: number;
    }[];
    const original = revList.reduce((a, b) =>
      (a.revisionNo ?? a.id) <= (b.revisionNo ?? b.id) ? a : b,
    );
    const rollback = await admin
      .post(`/api/admin/pages/${pageId}/rollback/${original.id}`)
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(rollback.status).toBe(200);
    const pubRestored = await request(app).get("/api/pages/museum");
    const restoredHero = (pubRestored.body.sections as DraftSection[]).find(
      (s) => s.type === "hero",
    );
    expect(
      (restoredHero?.config.backgroundImage as any)?.placement,
    ).toBeUndefined();
  }, 120000);

  it("refuses to publish a draft containing an invalid section", async () => {
    const admin = state.admin!;
    const csrf = state.csrf!;
    const id = state.museumId!;
    const draft = await admin
      .get(`/api/admin/pages/${id}/draft`)
      .set("X-CSRF-Token", csrf);
    expect(draft.status).toBe(200);
    // Bypass API validation by writing an invalid section straight into
    // the draft revision — publish must still refuse and preserve live.
    await handle.pool.query(
      "INSERT INTO page_sections (revision_id, type, sort_order, is_visible, config) VALUES (?, 'bogus_type', 99, 1, '{}')",
      [draft.body.revisionId],
    );
    const publish = await admin
      .post(`/api/admin/pages/${id}/publish`)
      .set("X-CSRF-Token", csrf)
      .send({});
    expect(publish.status).toBe(400);
    await handle.pool.query(
      "DELETE FROM page_sections WHERE revision_id = ? AND type = 'bogus_type'",
      [draft.body.revisionId],
    );
    const pub = await request(app).get("/api/pages/museum");
    expect(pub.status).toBe(200);
    expect(heroHeading(pub.body.sections)).toBeTruthy();
  }, 60000);

  it("enforces slug rules and protects system pages", async () => {
    const admin = state.admin!;
    const csrf = state.csrf!;
    const reserved = await admin
      .post("/api/admin/pages")
      .set("X-CSRF-Token", csrf)
      .send({ slug: "admin", title: "Nope" });
    expect(reserved.status).toBe(400);
    const duplicate = await admin
      .post("/api/admin/pages")
      .set("X-CSRF-Token", csrf)
      .send({ slug: "museum", title: "Dupe" });
    expect(duplicate.status).toBe(409);
    const created = await admin
      .post("/api/admin/pages")
      .set("X-CSRF-Token", csrf)
      .send({ slug: `it-page-${runId}`, title: "IT Page" });
    expect(created.status).toBe(201);
    const del = await admin
      .delete(`/api/admin/pages/${created.body.id ?? created.body.page?.id}`)
      .set("X-CSRF-Token", csrf);
    expect(del.status).toBe(200);
    const delSystem = await admin
      .delete(`/api/admin/pages/${state.museumId}`)
      .set("X-CSRF-Token", csrf);
    expect(delSystem.status).toBe(403);
  }, 60000);

  it("validates uploads by content, serves variants, blocks referenced deletes", async () => {
    const admin = state.admin!;
    const csrf = state.csrf!;
    const png = await sharp({
      create: { width: 1000, height: 500, channels: 3, background: "#336699" },
    })
      .png()
      .toBuffer();
    const upload = await admin
      .post("/api/admin/media")
      .set("X-CSRF-Token", csrf)
      .attach("file", png, "photo.png");
    expect(upload.status).toBe(201);
    const assetId = upload.body.id as number;
    expect(assetId).toBeTruthy();

    const master = await request(app).get(`/api/media/${assetId}/file/master`);
    expect(master.status).toBe(200);
    const thumb = await request(app).get(`/api/media/${assetId}/file/thumb`);
    expect(thumb.status).toBe(200);

    const text = await admin
      .post("/api/admin/media")
      .set("X-CSRF-Token", csrf)
      .attach("file", Buffer.from("not an image"), "fake.png");
    expect(text.status).toBe(400);
    const svg = await admin
      .post("/api/admin/media")
      .set("X-CSRF-Token", csrf)
      .attach(
        "file",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
        "x.svg",
      );
    expect(svg.status).toBe(400);

    // Reference it as the home page OG image → delete blocked.
    await handle.db
      .update(pages)
      .set({ ogImageMediaId: assetId })
      .where(eq(pages.slug, "home"));
    const blocked = await admin
      .delete(`/api/admin/media/${assetId}`)
      .set("X-CSRF-Token", csrf);
    expect(blocked.status).toBe(409);
    await handle.db
      .update(pages)
      .set({ ogImageMediaId: null })
      .where(eq(pages.slug, "home"));
    const removed = await admin
      .delete(`/api/admin/media/${assetId}`)
      .set("X-CSRF-Token", csrf);
    expect(removed.status).toBe(200);
    const gone = await request(app).get(`/api/media/${assetId}/file/master`);
    expect(gone.status).toBe(404);
  }, 120000);
});
