ALTER TABLE "copy_settings" ADD COLUMN "sl_bounce_bps" integer;--> statement-breakpoint
ALTER TABLE "copy_settings" ADD COLUMN "hard_stop_bps" integer;--> statement-breakpoint
ALTER TABLE "copy_settings" ADD COLUMN "oor_above_minutes" integer;--> statement-breakpoint
ALTER TABLE "manual_settings" ADD COLUMN "sl_bounce_bps" integer;--> statement-breakpoint
ALTER TABLE "manual_settings" ADD COLUMN "hard_stop_bps" integer;--> statement-breakpoint
ALTER TABLE "manual_settings" ADD COLUMN "oor_above_minutes" integer;--> statement-breakpoint
ALTER TABLE "positions" ADD COLUMN "sl_bounce_bps" integer;--> statement-breakpoint
ALTER TABLE "positions" ADD COLUMN "hard_stop_bps" integer;--> statement-breakpoint
ALTER TABLE "positions" ADD COLUMN "oor_above_minutes" integer;--> statement-breakpoint
ALTER TABLE "positions" ADD COLUMN "exit_state" jsonb;