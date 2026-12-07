-- Hand-written: drizzle-kit does not emit virtual tables or triggers.
-- Full-text index of message text, read by sessions.search. One row per
-- `message.%` event with a string `text`; `event_id` joins it back to events.
-- Plain text only, never the payload JSON.
CREATE VIRTUAL TABLE `message_search` USING fts5(
	text,
	event_id UNINDEXED,
	tokenize = 'porter unicode61 remove_diacritics 2'
);
--> statement-breakpoint
-- Inline payloads are indexed as they are inserted, by whatever path writes
-- them. Payloads offloaded to R2 are stored as `{}` with a payload_ref, so the
-- events service indexes their text itself. A migration that recreates events
-- must add this trigger back.
CREATE TRIGGER `events_message_search` AFTER INSERT ON `events`
WHEN new.type LIKE 'message.%'
	AND CASE WHEN json_valid(new.payload) THEN json_type(new.payload, '$.text') = 'text' ELSE 0 END
BEGIN
	INSERT INTO `message_search` (text, event_id)
	VALUES (json_extract(new.payload, '$.text'), new.id);
END;
--> statement-breakpoint
-- Backfill: every inline message event written before this migration.
INSERT INTO `message_search` (text, event_id)
SELECT json_extract(payload, '$.text'), id FROM `events`
WHERE type LIKE 'message.%'
	AND CASE WHEN json_valid(payload) THEN json_type(payload, '$.text') = 'text' ELSE 0 END;
