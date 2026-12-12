import type { StorageObjectKey } from "../../common/storage/storage.types";

// Where a card's PDF lives. A card rendered since PDFs were kept per revision
// names its revision (pdfRevision); an older one sits at the revision-less path
// and is read from there as it always was.
export function currentPdfKey(card: { termId: string; studentId: string; pdfRevision: number | null }): StorageObjectKey {
  return card.pdfRevision !== null
    ? { kind: "report-card-revision", termId: card.termId, studentId: card.studentId, revision: card.pdfRevision }
    : { kind: "report-card", termId: card.termId, studentId: card.studentId };
}
