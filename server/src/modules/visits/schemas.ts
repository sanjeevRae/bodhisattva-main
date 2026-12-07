/**
 * Plan Visit booking DTO (migration 0028) — strict like the contact
 * DTO: unknown keys are rejected, single-line fields reject control
 * characters, and the email additionally rejects percent-encoded
 * CR/LF. Business rules that need the clock or the database (Monday,
 * past date, 90-day window, price) live in the service; shape rules
 * (visitor type vs count) live here so they fail as one 400.
 */
import { z } from "zod";
import { phoneSchema } from "../../utils/phone.js";

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const ENCODED_CRLF = /%(0d|0a)/i;
/** Everything except \n (\x0A) and \t (\x09). */
const NOTES_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export const VISIT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const createVisitBookingSchema = z
  .object({
    visitDate: z
      .string()
      .trim()
      .regex(VISIT_DATE_RE, "Visit date must be a date (YYYY-MM-DD)"),
    visitorType: z.enum(["INDIVIDUAL", "GROUP"]),
    visitorCount: z.coerce.number().int().min(1).max(50),
    fullName: z
      .string()
      .trim()
      .min(1, "Full name is required")
      .max(120)
      .refine(
        (value) => !CONTROL_CHARS.test(value),
        "Full name contains invalid characters",
      ),
    email: z
      .string()
      .trim()
      .min(1, "Email is required")
      .max(254)
      .superRefine((value, ctx) => {
        if (
          CONTROL_CHARS.test(value) ||
          ENCODED_CRLF.test(value) ||
          !z.string().email().safeParse(value).success
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Invalid email address",
          });
        }
      }),
    // Shape only here; the numbering-plan check (normalizePhone) runs
    // in the service, exactly as at signup.
    phone: phoneSchema,
    guideRequested: z.boolean().default(false),
    notes: z
      .string()
      .transform((value) => value.trim().replace(NOTES_CONTROL_CHARS, ""))
      .pipe(z.string().max(1000, "Notes must be at most 1000 characters"))
      .optional(),
    /** Honeypot — see contact/schemas.ts. */
    website: z.string().max(200).optional(),
    /** Turnstile token — enforced in the service only when configured. */
    turnstileToken: z.string().max(2048).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.visitorType === "INDIVIDUAL" && value.visitorCount !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["visitorCount"],
        message: "An individual booking is for 1 person",
      });
    }
    if (value.visitorType === "GROUP" && value.visitorCount < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["visitorCount"],
        message: "A group booking needs at least 2 people",
      });
    }
  });
export type CreateVisitBookingInput = z.infer<typeof createVisitBookingSchema>;

export const visitListQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  visitDate: z
    .string()
    .regex(VISIT_DATE_RE, "visitDate must be YYYY-MM-DD")
    .optional(),
  bookingStatus: z.enum(["CONFIRMED", "CANCELLED"]).optional(),
  paymentStatus: z.enum(["UNPAID", "PAID", "WAIVED"]).optional(),
});
export type VisitListQuery = z.infer<typeof visitListQuerySchema>;
