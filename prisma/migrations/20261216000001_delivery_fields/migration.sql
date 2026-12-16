-- Delivery pipeline board: live changes to config rows that already exist.
-- The Sales seed is insert-only (it never updates a row that is there), so the
-- changes to existing fields and stages must be made here. The NEW fields
-- (Product, In-Home Week, Signed agreement, Payment processed) are added by the
-- seed (src/lib/sales/seed-data.ts), not here.
--
-- Every statement is safe to run twice and does nothing on an empty database.
-- Nothing is deleted or dropped.
--
-- Decision: the start field keeps "Not sure yet" as a third option, so a deal
-- that already says it is not orphaned.

-- 1. Mailing Number is also shown on Client Delivery cards. An empty list means
--    "every pipeline", so a field an admin already opened to all is left alone.
UPDATE "SalesCustomField"
SET "pipelineKeys" = array_append("pipelineKeys", 'client-delivery'),
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'mailing-number'
  AND cardinality("pipelineKeys") > 0
  AND NOT ('client-delivery' = ANY("pipelineKeys"));

-- 2. "How would you like to start?" gets the new option names.
UPDATE "SalesCustomField"
SET "options" = ARRAY['Build My Annual Plan', 'Start My 90-Day Trial', 'Not sure yet']::TEXT[],
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'how-would-you-like-to-start'
  AND "options" IS DISTINCT FROM ARRAY['Build My Annual Plan', 'Start My 90-Day Trial', 'Not sure yet']::TEXT[];

-- 3. Answers already stored on deals move to the new names, so none is orphaned.
--    "Not sure yet" stays as it is.
UPDATE "SalesCustomFieldValue"
SET "value" = 'Build My Annual Plan',
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "value" = 'Full program'
  AND "fieldId" IN (SELECT "id" FROM "SalesCustomField" WHERE "key" = 'how-would-you-like-to-start');

UPDATE "SalesCustomFieldValue"
SET "value" = 'Start My 90-Day Trial',
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "value" = '90-day trial'
  AND "fieldId" IN (SELECT "id" FROM "SalesCustomField" WHERE "key" = 'how-would-you-like-to-start');

-- 4. Delivery cards never turn amber for sitting too long: no rotting days on any
--    stage of a Delivery pipeline.
UPDATE "SalesStage"
SET "rottingDays" = NULL,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "rottingDays" IS NOT NULL
  AND "pipelineId" IN (SELECT "id" FROM "SalesPipeline" WHERE "kind" = 'DELIVERY');
