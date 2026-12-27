CREATE INDEX `media_unattached_since_idx` ON `media` (`unattached_since`) WHERE "media"."unattached_since" is not null;--> statement-breakpoint
CREATE INDEX `media_upload_abort_at_idx` ON `media` (`upload_abort_at`) WHERE "media"."upload_abort_at" is not null;--> statement-breakpoint
CREATE INDEX `post_due_at_idx` ON `post` (`status`,`due_at`,`id`) WHERE ("post"."due_at" is not null and "post"."held_at" is null and "post"."trashed_at" is null);--> statement-breakpoint
CREATE INDEX `post_trashed_at_idx` ON `post` (`status`,`trashed_at`) WHERE "post"."trashed_at" is not null;