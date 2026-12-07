-- 0028_visit_ticketing (2026-12-07)
-- Plan Visit ticketing: the visit_bookings table plus the three new
-- permissions (visits.read / visits.manage / visits.settings.manage)
-- in the catalogue, granted to ADMIN only. SUPER_ADMIN needs no grant
-- rows (runtime-resolved to the full catalogue). Idempotent
-- INSERT IGNORE in the 0019/0026/0027 pattern. Fresh databases receive
-- the same state from the seed matrix (seed-data/permissions.ts).
CREATE TABLE `visit_bookings` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`booking_code` varchar(20) NOT NULL,
	`visit_date` date NOT NULL,
	`visitor_type` varchar(16) NOT NULL,
	`visitor_count` int unsigned NOT NULL,
	`full_name` varchar(120) NOT NULL,
	`email` varchar(254) NOT NULL,
	`phone` varchar(32) NOT NULL,
	`guide_requested` boolean NOT NULL DEFAULT false,
	`unit_price` decimal(12,2) NOT NULL,
	`guide_fee` decimal(12,2) NOT NULL,
	`total_amount` decimal(12,2) NOT NULL,
	`booking_status` varchar(16) NOT NULL DEFAULT 'CONFIRMED',
	`payment_status` varchar(16) NOT NULL DEFAULT 'UNPAID',
	`checked_in_at` datetime(3),
	`checked_in_by` bigint unsigned,
	`notes` text,
	`pdf_storage_name` varchar(255),
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `visit_bookings_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_visit_bookings_code` UNIQUE(`booking_code`)
);
--> statement-breakpoint
CREATE INDEX `idx_visit_bookings_date` ON `visit_bookings` (`visit_date`);--> statement-breakpoint
CREATE INDEX `idx_visit_bookings_email` ON `visit_bookings` (`email`);--> statement-breakpoint
CREATE INDEX `idx_visit_bookings_created` ON `visit_bookings` (`created_at`);--> statement-breakpoint
INSERT IGNORE INTO `permissions` (`code`, `description`) VALUES ('visits.read', 'View museum visit bookings (Plan Visit)');
--> statement-breakpoint
INSERT IGNORE INTO `permissions` (`code`, `description`) VALUES ('visits.manage', 'Manage visit bookings: mark paid, check in, cancel');
--> statement-breakpoint
INSERT IGNORE INTO `permissions` (`code`, `description`) VALUES ('visits.settings.manage', 'Ticketing-scoped settings only: per-person price, guide fee, booking contacts');
--> statement-breakpoint
INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.`id`, p.`id` FROM `roles` r, `permissions` p
WHERE r.`code` = 'ADMIN'
  AND p.`code` IN ('visits.read', 'visits.manage', 'visits.settings.manage');