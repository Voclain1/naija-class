-- Which revision's PDF the card's current file belongs to. NULL = the file (if any)
-- sits at the older revision-less path, written before PDFs were kept per revision;
-- it is read from there and never fabricated into a revision-keyed file.
ALTER TABLE "report_cards" ADD COLUMN "pdf_revision" INTEGER;
