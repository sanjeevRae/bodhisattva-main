-- Rollback for 0031_roles_baseline_and_admin_user_management: remove
-- only the behavioural change 0031 introduced — the ADMIN
-- user-management grants (owner rules, 2026-12-08). The baseline
-- repair rows (roles, permissions, and the rest of the matrix) are
-- NOT removed: they restore the seed invariant, and deleting role or
-- permission rows could orphan user_roles / role_permissions data
-- that predates this migration (same restraint as 0021's rollback).
DELETE rp FROM `role_permissions` rp
JOIN `roles` r ON r.`id` = rp.`role_id`
JOIN `permissions` p ON p.`id` = rp.`permission_id`
WHERE r.`code` = 'ADMIN'
  AND p.`code` IN ('roles.read', 'users.manage', 'invitations.create', 'invitations.read', 'invitations.revoke');
