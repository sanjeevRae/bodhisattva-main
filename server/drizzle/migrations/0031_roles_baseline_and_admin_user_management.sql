-- 0031_roles_baseline_and_admin_user_management (2026-12-08)
-- Two repairs in the 0021 blanket-repair pattern, both idempotent:
--
-- 1. BASELINE REPAIR. The four base roles, the permission catalogue
--    and the role->permission matrix exist ONLY as seed data
--    (seed-data/permissions.ts); no migration ever created them. A
--    database that was migrated but never seeded — or that lost rows
--    (a partial restore, a hand cleanup) — then fails every invite
--    and role change with "Roles are not initialised. Run the database
--    seed first." (owner report, 2026-12-08: inviting an Admin from
--    the production admin failed exactly this way while user/role
--    READS kept working). This migration re-inserts any missing
--    baseline rows from the same source of truth the seed uses, so a
--    migrated database is self-healing. Existing rows are untouched
--    except role name/description/is_system, which are refreshed
--    exactly as the seed's upsert does.
--
-- 2. ADMIN USER-MANAGEMENT GRANTS (owner user-management rules,
--    2026-12-08): ADMIN gains roles.read, users.manage and
--    invitations.create/read/revoke, so an Admin can invite Admin and
--    Store Admin accounts and remove Store Admin accounts. The rank
--    guards in the invitations/roles services bound those powers by
--    the actor's own rank; roles.manage (role assignment) stays
--    Super Admin-only. Fresh databases receive the same matrix from
--    the seed; PERMISSIONS.md records the decision.
INSERT INTO `roles` (`code`, `name`, `description`, `is_system`) VALUES
  ('SUPER_ADMIN', 'Super Admin', 'Full system control: administrators, roles, invitations, all content, all store operations, settings, audit logs', 1),
  ('ADMIN', 'Admin', 'Website content administration: CMS pages/sections, museum content, news, foundation, media, navigation', 1),
  ('STORE_ADMIN', 'Store Admin', 'Store operations only: products, categories, inventory, orders, invoices, invoice templates, store settings', 1),
  ('CUSTOMER', 'Customer', 'Own profile, addresses, cart, checkout, own orders and invoices', 1)
ON DUPLICATE KEY UPDATE `name` = VALUES(`name`), `description` = VALUES(`description`), `is_system` = 1;
--> statement-breakpoint
INSERT IGNORE INTO `permissions` (`code`, `module`, `description`) VALUES
  ('account.profile.read', 'account', 'View own profile'),
  ('account.profile.update', 'account', 'Edit own name/phone; initiate secure email-change process'),
  ('account.addresses.manage', 'account', 'Create/edit/delete own delivery addresses; set default'),
  ('account.orders.read', 'account', 'List and view own orders and order details'),
  ('account.invoices.read', 'account', 'List and download own invoices'),
  ('account.security.manage', 'account', 'Change own password; view and revoke own sessions; manage own MFA (admins)'),
  ('cms.pages.read', 'cms', 'List/view pages and drafts in the admin'),
  ('cms.pages.create', 'cms', 'Create pages'),
  ('cms.pages.update', 'cms', 'Edit page metadata, SEO fields, draft content; save drafts'),
  ('cms.pages.publish', 'cms', 'Publish/unpublish pages; make a revision live'),
  ('cms.pages.delete', 'cms', 'Delete/archive eligible pages'),
  ('cms.pages.restore', 'cms', 'View revisions and roll back to a previous revision'),
  ('cms.sections.create', 'cms', 'Add sections to a page'),
  ('cms.sections.update', 'cms', 'Edit section content/design configuration'),
  ('cms.sections.delete', 'cms', 'Delete sections'),
  ('cms.sections.reorder', 'cms', 'Drag-and-drop reordering of sections (persisted order)'),
  ('cms.menus.manage', 'cms', 'Manage navigation menus, menu items and footer columns'),
  ('media.read', 'media', 'Browse/search the media library (incl. the editor''s image picker)'),
  ('media.create', 'media', 'Upload media (subject to upload security controls)'),
  ('media.update', 'media', 'Rename, alt text, captions, folder/category changes, replacement'),
  ('media.delete', 'media', 'Delete media assets'),
  ('museum.collections.manage', 'museum', 'Create/edit/publish/reorder collections'),
  ('museum.exhibitions.manage', 'museum', 'Create/edit/publish exhibitions'),
  ('museum.gallery.manage', 'museum', 'Manage gallery items, captions, categories, years, ordering'),
  ('news.manage', 'news', 'Manage news clippings and news categories'),
  ('foundation.manage', 'foundation', 'Manage foundation programs, impact statistics and testimonials'),
  ('policy.manage', 'policy', 'Manage the legal policy pages (privacy, terms, accessibility)'),
  ('contact.read', 'contact', 'View contact-form submissions'),
  ('contact.manage', 'contact', 'Mark submissions resolved; delete submissions'),
  ('store.products.manage', 'store', 'Create/edit/archive products, images, variants, prices, featured flags'),
  ('store.categories.manage', 'store', 'Manage product categories'),
  ('store.inventory.manage', 'store', 'Adjust stock; view inventory movements/stock history'),
  ('store.orders.read', 'store', 'List/view all orders and the customer details needed for fulfilment'),
  ('store.orders.approve', 'store', 'Approve a PENDING_APPROVAL order (triggers invoice creation — idempotent)'),
  ('store.orders.cancel', 'store', 'Cancel an order under the cancellation policy (stock/invoice adjustments)'),
  ('store.orders.update', 'store', 'Advance fulfilment status (APPROVED → PROCESSING → SHIPPED → DELIVERED)'),
  ('store.invoices.manage', 'store', 'View/generate/download invoices; view delivery status'),
  ('store.invoices.resend', 'store', 'Resend / retry an invoice email (never creates a second invoice)'),
  ('store.invoice_templates.manage', 'store', 'Edit invoice template configuration and manage template versions'),
  ('store.reports.read', 'store', 'View store-specific operational reports'),
  ('store.reports.export', 'store', 'Download store insight reports as CSV/Excel files'),
  ('store.settings.manage', 'store', 'Store-scoped settings only: shipping fee, COD options, VAT rate'),
  ('visits.read', 'visits', 'View museum visit bookings (Plan Visit)'),
  ('visits.manage', 'visits', 'Manage visit bookings: mark paid, check in, cancel'),
  ('visits.settings.manage', 'visits', 'Ticketing-scoped settings only: per-person price, guide fee, booking contacts'),
  ('users.read', 'users', 'List/view user accounts (admin user management screens)'),
  ('users.manage', 'users', 'Activate/deactivate accounts; revoke sessions; reset MFA via authorized procedure'),
  ('roles.read', 'roles', 'View roles and their permission bundles'),
  ('roles.manage', 'roles', 'Assign/revoke roles; edit role permission bundles'),
  ('invitations.create', 'invitations', 'Create administrative invitations (email + role)'),
  ('invitations.read', 'invitations', 'List invitations and their status'),
  ('invitations.revoke', 'invitations', 'Revoke a pending invitation'),
  ('audit.read', 'audit', 'View and filter audit logs and login activity (Super Admin module)'),
  ('settings.manage', 'settings', 'Global site/system settings (site identity, SMTP-related non-secret settings, feature configuration)');
--> statement-breakpoint
INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.`id`, p.`id` FROM `roles` r, `permissions` p
WHERE r.`code` = 'SUPER_ADMIN'
  AND p.`code` IN ('account.profile.read', 'account.profile.update', 'account.addresses.manage', 'account.orders.read', 'account.invoices.read', 'account.security.manage', 'cms.pages.read', 'cms.pages.create', 'cms.pages.update', 'cms.pages.publish', 'cms.pages.delete', 'cms.pages.restore', 'cms.sections.create', 'cms.sections.update', 'cms.sections.delete', 'cms.sections.reorder', 'cms.menus.manage', 'media.read', 'media.create', 'media.update', 'media.delete', 'museum.collections.manage', 'museum.exhibitions.manage', 'museum.gallery.manage', 'news.manage', 'foundation.manage', 'policy.manage', 'contact.read', 'contact.manage', 'store.products.manage', 'store.categories.manage', 'store.inventory.manage', 'store.orders.read', 'store.orders.approve', 'store.orders.cancel', 'store.orders.update', 'store.invoices.manage', 'store.invoices.resend', 'store.invoice_templates.manage', 'store.reports.read', 'store.reports.export', 'store.settings.manage', 'visits.read', 'visits.manage', 'visits.settings.manage', 'users.read', 'users.manage', 'roles.read', 'roles.manage', 'invitations.create', 'invitations.read', 'invitations.revoke', 'audit.read', 'settings.manage');
--> statement-breakpoint
INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.`id`, p.`id` FROM `roles` r, `permissions` p
WHERE r.`code` = 'ADMIN'
  AND p.`code` IN ('account.profile.read', 'account.profile.update', 'account.addresses.manage', 'account.orders.read', 'account.invoices.read', 'account.security.manage', 'roles.read', 'users.manage', 'invitations.create', 'invitations.read', 'invitations.revoke', 'store.settings.manage', 'store.orders.read', 'store.orders.approve', 'store.orders.cancel', 'store.orders.update', 'store.reports.read', 'store.reports.export', 'visits.read', 'visits.manage', 'visits.settings.manage', 'cms.pages.read', 'cms.pages.create', 'cms.pages.update', 'cms.pages.publish', 'cms.pages.delete', 'cms.pages.restore', 'cms.sections.create', 'cms.sections.update', 'cms.sections.delete', 'cms.sections.reorder', 'cms.menus.manage', 'media.read', 'media.create', 'media.update', 'media.delete', 'museum.collections.manage', 'museum.exhibitions.manage', 'museum.gallery.manage', 'news.manage', 'foundation.manage', 'policy.manage', 'contact.read', 'contact.manage');
--> statement-breakpoint
INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.`id`, p.`id` FROM `roles` r, `permissions` p
WHERE r.`code` = 'STORE_ADMIN'
  AND p.`code` IN ('account.profile.read', 'account.profile.update', 'account.addresses.manage', 'account.orders.read', 'account.invoices.read', 'account.security.manage', 'media.read', 'media.create', 'media.update', 'store.products.manage', 'store.categories.manage', 'store.inventory.manage', 'store.orders.read', 'store.orders.approve', 'store.orders.cancel', 'store.orders.update', 'store.invoices.manage', 'store.invoices.resend', 'store.invoice_templates.manage', 'store.reports.read', 'store.reports.export', 'store.settings.manage');
--> statement-breakpoint
INSERT IGNORE INTO `role_permissions` (`role_id`, `permission_id`)
SELECT r.`id`, p.`id` FROM `roles` r, `permissions` p
WHERE r.`code` = 'CUSTOMER'
  AND p.`code` IN ('account.profile.read', 'account.profile.update', 'account.addresses.manage', 'account.orders.read', 'account.invoices.read', 'account.security.manage');
