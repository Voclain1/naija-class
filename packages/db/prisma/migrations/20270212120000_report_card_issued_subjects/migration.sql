-- The exact content of an issued report card (Academic Flexibility 2.0).
-- Written at release, from the marks and grades as they stood at that moment,
-- so a saved version later shows what families were shown rather than a
-- reconstruction from live data. NULL on cards released before this column
-- existed; those are archived as "reconstructed at reopen" and labelled so.
ALTER TABLE "report_cards" ADD COLUMN "issued_subjects" JSONB;
