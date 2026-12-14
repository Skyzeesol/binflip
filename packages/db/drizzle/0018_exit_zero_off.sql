-- TP / SL / trailing of 0 used to mean "close at 0%" (every fresh position closed at break-even). 0 now means off.
-- Open copies that saved a 0 at open take their leader's current (non-zero) setting, which the user has since fixed.
UPDATE "positions" AS p SET "take_profit_bps" = cs."take_profit_bps" FROM "copy_settings" AS cs WHERE p."leader_id" = cs."leader_id" AND p."state" <> 'CLOSED' AND p."take_profit_bps" <= 0 AND cs."take_profit_bps" > 0;--> statement-breakpoint
UPDATE "positions" AS p SET "stop_loss_bps" = cs."stop_loss_bps" FROM "copy_settings" AS cs WHERE p."leader_id" = cs."leader_id" AND p."state" <> 'CLOSED' AND p."stop_loss_bps" <= 0 AND cs."stop_loss_bps" > 0;--> statement-breakpoint
UPDATE "positions" AS p SET "trailing_stop_bps" = cs."trailing_stop_bps" FROM "copy_settings" AS cs WHERE p."leader_id" = cs."leader_id" AND p."state" <> 'CLOSED' AND p."trailing_stop_bps" <= 0 AND cs."trailing_stop_bps" > 0;--> statement-breakpoint
UPDATE "copy_settings" SET "take_profit_bps" = NULL WHERE "take_profit_bps" <= 0;--> statement-breakpoint
UPDATE "copy_settings" SET "stop_loss_bps" = NULL WHERE "stop_loss_bps" <= 0;--> statement-breakpoint
UPDATE "copy_settings" SET "trailing_stop_bps" = NULL WHERE "trailing_stop_bps" <= 0;--> statement-breakpoint
UPDATE "manual_settings" SET "take_profit_bps" = NULL WHERE "take_profit_bps" <= 0;--> statement-breakpoint
UPDATE "manual_settings" SET "stop_loss_bps" = NULL WHERE "stop_loss_bps" <= 0;--> statement-breakpoint
UPDATE "manual_settings" SET "trailing_stop_bps" = NULL WHERE "trailing_stop_bps" <= 0;--> statement-breakpoint
UPDATE "positions" SET "take_profit_bps" = NULL WHERE "take_profit_bps" <= 0;--> statement-breakpoint
UPDATE "positions" SET "stop_loss_bps" = NULL WHERE "stop_loss_bps" <= 0;--> statement-breakpoint
UPDATE "positions" SET "trailing_stop_bps" = NULL WHERE "trailing_stop_bps" <= 0;
