DROP TABLE `browser_sessions`;--> statement-breakpoint
-- Takeover requests now carry a discriminated target (docs/v4/browser-control.md,
-- "Human handoff"). Rows from before it held { machineId, reason }.
UPDATE `run_requests` SET `display` = json_object('reason', json_extract(`display`, '$.reason'), 'target', json_object('kind', 'computer', 'machineId', json_extract(`display`, '$.machineId'))) WHERE `kind` = 'takeover' AND json_extract(`display`, '$.target') IS NULL;