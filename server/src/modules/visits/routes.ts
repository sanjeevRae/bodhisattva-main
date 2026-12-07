/**
 * Plan Visit routes (migration 0028).
 *
 * Public router — mount at `/api`:
 *   POST /visits               book a visit (unauthenticated; Origin
 *                              check + CSRF-exempt like /api/contact,
 *                              honeypot, rate limits, Turnstile-when-
 *                              configured — all in the service)
 *   GET  /visits/:code/pdf     the visit-token PDF; the booking code
 *                              (60+ bits of entropy) is the credential,
 *                              and the endpoint is rate-limited
 *
 * Admin router — mount at `/api/admin` (full session + permissions):
 *   GET  /visits               visits.read
 *   GET  /visits/stats         visits.read (registered before :id)
 *   POST /visits               visits.manage (desk create)
 *   GET  /visits/:id           visits.read
 *   GET  /visits/:id/pdf       visits.read
 *   PATCH /visits/:id          visits.manage (edit)
 *   POST /visits/:id/mark-paid visits.manage
 *   POST /visits/:id/check-in  visits.manage
 *   POST /visits/:id/cancel    visits.manage
 *   POST /visits/:id/void      visits.manage (Delete = soft delete)
 *   POST /visits/:id/resend-token visits.manage
 */
import { AppError } from "@bodhisattva/shared/errors";
import {
  buildPaginationMeta,
  paginationQuerySchema,
} from "@bodhisattva/shared/pagination";
import type { Request, Response } from "express";
import { Router } from "express";
import type { Logger } from "pino";
import { z } from "zod";
import type { AppConfig } from "../../config/env.js";
import type { Database } from "../../database/client.js";
import { createRequireAuth } from "../../middleware/auth.js";
import {
  getAuthContext,
  requirePermission,
} from "../../middleware/authorization.js";
import { asyncHandler } from "../../utils/async-handler.js";
import {
  adminCreateVisitBookingSchema,
  adminUpdateVisitBookingSchema,
  createVisitBookingSchema,
  visitListQuerySchema,
} from "./schemas.js";
import {
  createVisitsService,
  type RequestMeta,
  type VisitsActor,
} from "./service.js";

export interface VisitsRouterDeps {
  db: Database;
  config: AppConfig;
  logger: Logger;
}

const idParamSchema = z.coerce.number().int().positive();

function requestMeta(req: Request): RequestMeta {
  return {
    ipAddress: req.ip ?? null,
    userAgent: req.header("user-agent") ?? null,
  };
}

function actorOf(req: Request): VisitsActor {
  const auth = getAuthContext(req);
  return { userId: auth.userId, email: auth.email };
}

function sendData(res: Response, status: number, data: unknown): void {
  res
    .status(status)
    .json({ success: true, data, requestId: res.locals.requestId });
}

function sendPdf(res: Response, buffer: Buffer, filename: string): void {
  res
    .status(200)
    .setHeader("Content-Type", "application/pdf")
    .setHeader("Content-Disposition", `attachment; filename="${filename}"`)
    .send(buffer);
}

export function createVisitsPublicRouter(deps: VisitsRouterDeps): Router {
  const service = createVisitsService(deps);
  const router = Router();

  router.post(
    "/visits",
    asyncHandler(async (req: Request, res: Response) => {
      const input = createVisitBookingSchema.parse(req.body);
      const result = await service.createBooking(input, requestMeta(req));
      if ("honeypot" in result) {
        // Bot-shaped success (contact-form pattern): nothing was
        // stored or sent, and no booking code exists to hand back.
        sendData(res, 200, { booked: true });
        return;
      }
      sendData(res, 201, {
        booking: result.booking,
        created: result.created,
        pdfUrl: `/api/visits/${encodeURIComponent(result.booking.bookingCode)}/pdf`,
      });
    }),
  );

  router.get(
    "/visits/:code/pdf",
    asyncHandler(async (req: Request, res: Response) => {
      await service.enforcePdfLimit(req.ip ?? null);
      const code = String(req.params.code ?? "");
      const pdf = await service.getPublicVisitPdf(code);
      if (!pdf) throw AppError.notFound("Visit token not found.");
      sendPdf(res, pdf, `${code.trim().toUpperCase()}.pdf`);
    }),
  );

  return router;
}

export function createVisitsAdminRouter(deps: VisitsRouterDeps): Router {
  const service = createVisitsService(deps);
  const router = Router();
  const requireAuth = createRequireAuth(deps);
  const fullSession = requireAuth({ allowLevels: ["full"] });
  const visitsRead = requirePermission(deps.db, "visits.read");
  const visitsManage = requirePermission(deps.db, "visits.manage");

  const listQuerySchema = paginationQuerySchema.extend(visitListQuerySchema.shape);

  router.get(
    "/visits",
    fullSession,
    visitsRead,
    asyncHandler(async (req: Request, res: Response) => {
      const query = listQuerySchema.parse(req.query);
      const result = await service.listAdminBookings(query, query);
      res.status(200).json({
        success: true,
        data: result.items,
        meta: { ...buildPaginationMeta(result.total, query), totalPeople: result.totalPeople },
        requestId: res.locals.requestId,
      });
    }),
  );

  // Registered BEFORE /visits/:id so "stats" is never parsed as an id.
  router.get(
    "/visits/stats",
    fullSession,
    visitsRead,
    asyncHandler(async (req: Request, res: Response) => {
      sendData(res, 200, await service.getStats());
    }),
  );

  router.post(
    "/visits",
    fullSession,
    visitsManage,
    asyncHandler(async (req: Request, res: Response) => {
      const input = adminCreateVisitBookingSchema.parse(req.body);
      const booking = await service.createAdminBooking(
        input,
        actorOf(req),
        requestMeta(req),
      );
      sendData(res, 201, {
        booking,
        pdfUrl: `/api/visits/${encodeURIComponent(booking.bookingCode)}/pdf`,
      });
    }),
  );

  router.get(
    "/visits/:id/pdf",
    fullSession,
    visitsRead,
    asyncHandler(async (req: Request, res: Response) => {
      const id = idParamSchema.parse(req.params.id);
      const booking = await service.getAdminBooking(id);
      if (!booking) throw AppError.notFound("Visit booking not found.");
      const pdf = await service.getAdminVisitPdf(id);
      if (!pdf) throw AppError.notFound("Visit token not found.");
      sendPdf(res, pdf, `${booking.bookingCode}.pdf`);
    }),
  );

  router.get(
    "/visits/:id",
    fullSession,
    visitsRead,
    asyncHandler(async (req: Request, res: Response) => {
      const id = idParamSchema.parse(req.params.id);
      const booking = await service.getAdminBooking(id);
      if (!booking) throw AppError.notFound("Visit booking not found.");
      sendData(res, 200, booking);
    }),
  );

  const action =
    (name: "mark-paid" | "check-in" | "cancel") =>
    asyncHandler(async (req: Request, res: Response) => {
      const id = idParamSchema.parse(req.params.id);
      const booking = await service.adminAction(
        id,
        name,
        actorOf(req),
        requestMeta(req),
      );
      sendData(res, 200, booking);
    });

  router.post("/visits/:id/mark-paid", fullSession, visitsManage, action("mark-paid"));
  router.post("/visits/:id/check-in", fullSession, visitsManage, action("check-in"));
  router.post("/visits/:id/cancel", fullSession, visitsManage, action("cancel"));

  router.patch(
    "/visits/:id",
    fullSession,
    visitsManage,
    asyncHandler(async (req: Request, res: Response) => {
      const id = idParamSchema.parse(req.params.id);
      const input = adminUpdateVisitBookingSchema.parse(req.body);
      const booking = await service.updateBooking(
        id,
        input,
        actorOf(req),
        requestMeta(req),
      );
      sendData(res, 200, booking);
    }),
  );

  router.post(
    "/visits/:id/void",
    fullSession,
    visitsManage,
    asyncHandler(async (req: Request, res: Response) => {
      const id = idParamSchema.parse(req.params.id);
      const booking = await service.voidBooking(id, actorOf(req), requestMeta(req));
      sendData(res, 200, booking);
    }),
  );

  router.post(
    "/visits/:id/resend-token",
    fullSession,
    visitsManage,
    asyncHandler(async (req: Request, res: Response) => {
      const id = idParamSchema.parse(req.params.id);
      const booking = await service.resendToken(id, actorOf(req), requestMeta(req));
      sendData(res, 200, booking);
    }),
  );

  return router;
}
