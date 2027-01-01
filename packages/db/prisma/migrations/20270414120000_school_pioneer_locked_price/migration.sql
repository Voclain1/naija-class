-- Phase B: pioneer locked price, honoured after free term even if prices rise.
ALTER TABLE "schools" ADD COLUMN "pioneer_locked_plan" "SchoolPlan";
ALTER TABLE "schools" ADD COLUMN "pioneer_locked_price_per_term_kobo" INTEGER;
ALTER TABLE "schools" ADD CONSTRAINT "schools_pioneer_locked_price_nonnegative"
  CHECK ("pioneer_locked_price_per_term_kobo" IS NULL OR "pioneer_locked_price_per_term_kobo" >= 0);
