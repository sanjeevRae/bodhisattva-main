-- Rollback for 0029_visit_booking_admin_edits: drop created_by and
-- restore email to NOT NULL. (Rows a desk booking left with a NULL
-- email must be deleted or backfilled first, or the MODIFY fails —
-- that is intentional: the rollback refuses to invent addresses.)
ALTER TABLE `visit_bookings` DROP COLUMN `created_by`;--> statement-breakpoint
ALTER TABLE `visit_bookings` MODIFY COLUMN `email` varchar(254) NOT NULL;
