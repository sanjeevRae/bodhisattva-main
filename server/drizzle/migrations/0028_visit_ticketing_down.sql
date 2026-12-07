-- Rollback for 0028_visit_ticketing: remove the ADMIN grants and the
-- visits.* catalogue rows 0028 added, and drop the visit_bookings
-- table. (A database rolled back this way also needs the seed matrix
-- reverted, or the next seed restores the grants — the seed inserts
-- any missing matrix rows idempotently. The compiled catalogue in
-- shared/src/permissions.ts must drop the codes too, or the boot
-- parity check refuses to start.)
DELETE rp FROM `role_permissions` rp
JOIN `roles` r ON r.`id` = rp.`role_id`
JOIN `permissions` p ON p.`id` = rp.`permission_id`
WHERE r.`code` = 'ADMIN'
  AND p.`code` IN ('visits.read', 'visits.manage', 'visits.settings.manage');
--> statement-breakpoint
DELETE FROM `permissions` WHERE `code` IN ('visits.read', 'visits.manage', 'visits.settings.manage');
--> statement-breakpoint
DROP TABLE `visit_bookings`;
