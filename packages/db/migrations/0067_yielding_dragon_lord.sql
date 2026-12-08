DROP INDEX `agents_computer_machine_unique`;--> statement-breakpoint
CREATE INDEX `agents_computer_machine_idx` ON `agents` (`computer_machine_id`) WHERE "agents"."computer_machine_id" is not null;