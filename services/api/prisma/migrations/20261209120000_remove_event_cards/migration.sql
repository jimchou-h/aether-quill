-- AQ-401: remove the obsolete event-card data and settings only.
DROP TABLE IF EXISTS "event_cards";

UPDATE "project_settings"
SET "settings_extensions" = "settings_extensions" - 'eventCardMemoryEnabled' - 'generateEventCardsOnSave'
WHERE jsonb_typeof("settings_extensions") = 'object'
  AND ("settings_extensions" ? 'eventCardMemoryEnabled' OR "settings_extensions" ? 'generateEventCardsOnSave');
