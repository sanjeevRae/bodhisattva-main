-- 0030_ticket_settings_visibility (2026-12-08)
-- The ticket.* settings arrived with Plan Visit ticketing (0028) but
-- no migration or seed created their rows, and the admin save path
-- created them as PRIVATE (is_public = 0). GET /api/site only exposes
-- public settings, so the booking page never received the saved
-- WhatsApp / WeChat / price values and fell back to built-in
-- defaults: the WhatsApp and WeChat contact buttons never appeared
-- even after the number was saved in Settings. Insert any missing
-- rows with the documented defaults and repair the visibility of
-- rows that already exist. Values an admin already saved are kept;
-- only is_public is corrected. ticket.notify_email is staff-only and
-- stays private.
INSERT INTO `site_settings` (`setting_key`, `setting_value`, `is_public`) VALUES
  ('ticket.price_per_person', '"200"', 1),
  ('ticket.guide_fee', '"0"', 1),
  ('ticket.bookings_enabled', 'true', 1),
  ('ticket.contact_email', '"info@bodhisattvainternational.com"', 1),
  ('ticket.contact_whatsapp', '""', 1),
  ('ticket.contact_wechat', '""', 1),
  ('ticket.notify_email', '"info@bodhisattvainternational.com"', 0)
ON DUPLICATE KEY UPDATE `is_public` = VALUES(`is_public`);
