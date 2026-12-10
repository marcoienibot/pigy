CREATE TABLE `api_intake` (
	`media_id` text PRIMARY KEY NOT NULL,
	`began_at` integer NOT NULL,
	`upload_id` text,
	`swept_at` integer
);
