CREATE TABLE `browser_captures` (
	`agent_id` text NOT NULL,
	`byte_size` integer NOT NULL,
	`conversation_id` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`r2_key` text NOT NULL,
	`run_id` text,
	`sha256` text NOT NULL,
	`workspace_id` text NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`conversation_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `browser_captures_conversation_idx` ON `browser_captures` (`workspace_id`,`conversation_id`);--> statement-breakpoint
CREATE INDEX `browser_captures_expires_idx` ON `browser_captures` (`expires_at`);--> statement-breakpoint
CREATE TABLE `browser_intents` (
	`consumed_at` text,
	`conversation_id` text NOT NULL,
	`created_at` text NOT NULL,
	`document_id` text,
	`effect_enc` text,
	`expires_at` text NOT NULL,
	`id` text PRIMARY KEY NOT NULL,
	`input_digest` text NOT NULL,
	`kind` text NOT NULL,
	`request_id` text,
	`run_id` text NOT NULL,
	`status` text DEFAULT 'live' NOT NULL,
	`tab_id` text,
	`tool_key` text NOT NULL,
	`workspace_id` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`request_id`) REFERENCES `run_requests`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `browser_intents_lookup_idx` ON `browser_intents` (`run_id`,`tool_key`,`input_digest`,`status`);--> statement-breakpoint
CREATE INDEX `browser_intents_expires_idx` ON `browser_intents` (`expires_at`);--> statement-breakpoint
CREATE TABLE `browser_state_versions` (
	`byte_size` integer NOT NULL,
	`created_at` text NOT NULL,
	`generation` integer NOT NULL,
	`key_fingerprint` text NOT NULL,
	`r2_key` text NOT NULL,
	`sha256` text NOT NULL,
	`state_id` text NOT NULL,
	`status` text NOT NULL,
	`version` integer NOT NULL,
	`workspace_id` text NOT NULL,
	`wrapped_key` text NOT NULL,
	PRIMARY KEY(`state_id`, `version`),
	FOREIGN KEY (`state_id`) REFERENCES `browser_states`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `browser_state_versions_status_idx` ON `browser_state_versions` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `browser_states` (
	`agent_id` text NOT NULL,
	`backend` text NOT NULL,
	`claim_run_id` text,
	`conversation_id` text NOT NULL,
	`created_at` text NOT NULL,
	`current_version` integer,
	`durability_degraded_at` text,
	`expires_at` text NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`grant_epoch` integer DEFAULT 0 NOT NULL,
	`granted_by_user_id` text,
	`id` text PRIMARY KEY NOT NULL,
	`last_call_at` text NOT NULL,
	`last_checkpoint_at` text,
	`location` text NOT NULL,
	`login_user_id` text,
	`machine_id` text,
	`mode` text NOT NULL,
	`origins_enc` text,
	`origins_key_fingerprint` text,
	`previous_version` integer,
	`profile_id` text,
	`run_fence` integer DEFAULT 0 NOT NULL,
	`trimmed` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	`workspace_id` text NOT NULL,
	FOREIGN KEY (`agent_id`) REFERENCES `agents`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`claim_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`conversation_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`machine_id`) REFERENCES `machines`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `browser_states_key_unique` ON `browser_states` (`workspace_id`,`agent_id`,`conversation_id`,`backend`);--> statement-breakpoint
CREATE INDEX `browser_states_expires_idx` ON `browser_states` (`expires_at`);--> statement-breakpoint
CREATE INDEX `browser_states_claim_idx` ON `browser_states` (`claim_run_id`) WHERE "browser_states"."claim_run_id" is not null;--> statement-breakpoint
CREATE INDEX `browser_states_machine_idx` ON `browser_states` (`machine_id`) WHERE "browser_states"."machine_id" is not null;