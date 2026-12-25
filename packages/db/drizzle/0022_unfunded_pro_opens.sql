-- Copies whose open failed half-way (position account created, deposit failed) were recorded with the planned
-- amount as "invested" (16 empty DLMM Pro positions after Meteora's 18 Dec program upgrade). Nothing went in:
-- mark them as unfunded empty opens, so the manager closes them and the rent comes back (or, if a deposit did
-- land after all, the executor marks them funded with their measured value).
UPDATE "positions" p
SET "state" = 'OPENING', "deposited_sol" = 0, "funded_at" = NULL
WHERE p."dry_run" = false
  AND p."state" = 'ACTIVE'
  AND p."our_position" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "txs" t
    WHERE t."position_id" = p."id" AND t."kind" = 'open' AND t."status" = 'failed' AND t."reason" = 'partial_needs_review'
  )
  AND NOT EXISTS (
    SELECT 1 FROM "txs" t
    WHERE t."position_id" = p."id" AND t."status" = 'confirmed' AND t."kind" IN ('open', 'add', 'rebalance', 'flip', 'compound')
  );
