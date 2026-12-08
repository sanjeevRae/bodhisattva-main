-- Rollback for 0030_ticket_settings_visibility: return the six
-- visitor-facing ticket.* settings to private (their pre-0030 state
-- on databases where the admin save created them) and drop any of
-- the seven rows that still hold the 0030 default values (i.e. rows
-- the up migration itself inserted and nobody has edited since).
UPDATE `site_settings` SET `is_public` = 0 WHERE `setting_key` IN (
  'ticket.price_per_person',
  'ticket.guide_fee',
  'ticket.bookings_enabled',
  'ticket.contact_email',
  'ticket.contact_whatsapp',
  'ticket.contact_wechat'
);--> statement-breakpoint
DELETE FROM `site_settings` WHERE
  (`setting_key` = 'ticket.price_per_person' AND `setting_value` = '"200"') OR
  (`setting_key` = 'ticket.guide_fee' AND `setting_value` = '"0"') OR
  (`setting_key` = 'ticket.bookings_enabled' AND `setting_value` = 'true') OR
  (`setting_key` = 'ticket.contact_email' AND `setting_value` = '"info@bodhisattvainternational.com"') OR
  (`setting_key` = 'ticket.contact_whatsapp' AND `setting_value` = '""') OR
  (`setting_key` = 'ticket.contact_wechat' AND `setting_value` = '""') OR
  (`setting_key` = 'ticket.notify_email' AND `setting_value` = '"info@bodhisattvainternational.com"');
