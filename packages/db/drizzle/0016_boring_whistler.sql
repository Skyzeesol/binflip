ALTER TABLE "positions" ADD COLUMN "withdrawn_sol" numeric(30, 9) DEFAULT '0';--> statement-breakpoint
-- Live copies that had a leader partial remove or a move before withdrawals were tracked: their PnL is unknown.
UPDATE "positions" SET "withdrawn_sol" = NULL WHERE "dry_run" = false AND "id" IN (SELECT "position_id" FROM "txs" WHERE "position_id" IS NOT NULL AND "dry_run" = false AND "status" = 'confirmed' AND "kind" IN ('remove', 'rebalance') AND coalesce("reason", '') <> 'manual');
