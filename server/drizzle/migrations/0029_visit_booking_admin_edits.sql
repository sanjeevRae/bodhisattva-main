-- 0029_visit_booking_admin_edits (2026-12-07)
-- Ticketing admin CRUD delta: desk-created bookings record WHO took
-- them (created_by, no FK — same rationale as checked_in_by: desk
-- history must survive account deletion), and the visitor email
-- becomes optional because phone/walk-in bookings taken at the desk
-- may have no email address (the public form still requires one).
-- booking_status stays a varchar: the new VOIDED status (soft delete)
-- needs no DDL.
ALTER TABLE `visit_bookings` ADD COLUMN `created_by` bigint unsigned;--> statement-breakpoint
ALTER TABLE `visit_bookings` MODIFY COLUMN `email` varchar(254) NULL;
