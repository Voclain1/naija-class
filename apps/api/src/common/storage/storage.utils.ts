import type { StorageObjectKey } from "./storage.types";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Centralised path builder. EVERY storage driver MUST route through this
// to construct on-disk / S3 keys. Reasons:
//   1. Single point of truth for layout — schools/<schoolId>/imports/<jobId>/<file>.
//   2. UUID validation on every component. A non-UUID schoolId or jobId
//      gets rejected here, BEFORE any I/O.
//   3. No way to pass a raw path. A caller wanting a different layout
//      must add a new case to StorageObjectKey AND a new branch here.
//
// If you find yourself wanting a raw-path setter on the driver, stop
// and add a new discriminated-union case here instead. That's the rule.
export function pathFor(schoolId: string, key: StorageObjectKey): string {
  if (!UUID_RE.test(schoolId)) {
    throw new Error(`storage: schoolId is not a UUID: ${redact(schoolId)}`);
  }
  switch (key.kind) {
    case "import-source": {
      if (!UUID_RE.test(key.jobId)) {
        throw new Error(`storage: jobId is not a UUID: ${redact(key.jobId)}`);
      }
      return `schools/${schoolId}/imports/${key.jobId}/source.csv`;
    }
    case "import-error-report": {
      if (!UUID_RE.test(key.jobId)) {
        throw new Error(`storage: jobId is not a UUID: ${redact(key.jobId)}`);
      }
      return `schools/${schoolId}/imports/${key.jobId}/error-report.csv`;
    }
    case "report-card": {
      if (!UUID_RE.test(key.termId)) {
        throw new Error(`storage: termId is not a UUID: ${redact(key.termId)}`);
      }
      if (!UUID_RE.test(key.studentId)) {
        throw new Error(`storage: studentId is not a UUID: ${redact(key.studentId)}`);
      }
      return `schools/${schoolId}/report-cards/${key.termId}/${key.studentId}.pdf`;
    }
    case "report-card-revision": {
      if (!UUID_RE.test(key.termId)) {
        throw new Error(`storage: termId is not a UUID: ${redact(key.termId)}`);
      }
      if (!UUID_RE.test(key.studentId)) {
        throw new Error(`storage: studentId is not a UUID: ${redact(key.studentId)}`);
      }
      if (!Number.isInteger(key.revision) || key.revision < 1 || key.revision > 10_000) {
        throw new Error("storage: revision is not a positive integer");
      }
      return `schools/${schoolId}/report-cards/${key.termId}/${key.studentId}/r${key.revision}.pdf`;
    }
    case "payment-receipt": {
      if (!UUID_RE.test(key.paymentId)) {
        throw new Error(`storage: paymentId is not a UUID: ${redact(key.paymentId)}`);
      }
      return `schools/${schoolId}/receipts/${key.paymentId}.html`;
    }
    case "expense-receipt": {
      if (!UUID_RE.test(key.expenseId)) {
        throw new Error(`storage: expenseId is not a UUID: ${redact(key.expenseId)}`);
      }
      return `schools/${schoolId}/expenses/${key.expenseId}/receipt`;
    }
    case "payroll-payslip": {
      if (!UUID_RE.test(key.payrollItemId)) {
        throw new Error(`storage: payrollItemId is not a UUID: ${redact(key.payrollItemId)}`);
      }
      return `schools/${schoolId}/payslips/${key.payrollItemId}.html`;
    }
    case "school-logo": {
      return `schools/${schoolId}/logo.${key.ext}`;
    }
    case "curriculum-document": {
      if (!UUID_RE.test(key.documentId)) {
        throw new Error(`storage: documentId is not a UUID: ${redact(key.documentId)}`);
      }
      return `schools/${schoolId}/curriculum/${key.documentId}/source`;
    }
    case "report-export": {
      if (!UUID_RE.test(key.exportId)) {
        throw new Error(`storage: exportId is not a UUID: ${redact(key.exportId)}`);
      }
      return `schools/${schoolId}/report-exports/${key.exportId}.pdf`;
    }
    case "health-document": {
      if (!UUID_RE.test(key.documentId)) {
        throw new Error(`storage: documentId is not a UUID: ${redact(key.documentId)}`);
      }
      if (!["jpg", "png", "webp", "pdf"].includes(key.ext)) {
        throw new Error(`storage: unsupported health-document extension: ${redact(key.ext)}`);
      }
      return `schools/${schoolId}/health/${key.documentId}.${key.ext}`;
    }
    case "submission-file": {
      if (!UUID_RE.test(key.fileId)) {
        throw new Error(`storage: fileId is not a UUID: ${redact(key.fileId)}`);
      }
      if (!["jpg", "png", "webp", "pdf"].includes(key.ext)) {
        throw new Error(`storage: unsupported submission-file extension: ${redact(key.ext)}`);
      }
      return `schools/${schoolId}/submissions/${key.fileId}.${key.ext}`;
    }
    case "library-resource": {
      if (!UUID_RE.test(key.resourceId)) {
        throw new Error(`storage: resourceId is not a UUID: ${redact(key.resourceId)}`);
      }
      // Typed "pdf", but checked anyway against a caller that casts.
      if ((key.ext as string) !== "pdf") {
        throw new Error(`storage: unsupported library-resource extension: ${redact(key.ext as string)}`);
      }
      return `schools/${schoolId}/library/${key.resourceId}.pdf`;
    }
    case "admission-document": {
      if (!UUID_RE.test(key.documentId)) {
        throw new Error(`storage: documentId is not a UUID: ${redact(key.documentId)}`);
      }
      if (!["jpg", "png", "webp", "pdf"].includes(key.ext)) {
        throw new Error(`storage: unsupported admission-document extension: ${redact(key.ext)}`);
      }
      return `schools/${schoolId}/admissions/${key.documentId}.${key.ext}`;
    }
    case "bank-transfer-proof": {
      if (!UUID_RE.test(key.claimId)) {
        throw new Error(`storage: claimId is not a UUID: ${redact(key.claimId)}`);
      }
      if (!["jpg", "png", "pdf"].includes(key.ext)) {
        throw new Error(`storage: unsupported bank-transfer-proof extension: ${redact(key.ext)}`);
      }
      return `schools/${schoolId}/bank-transfer-proofs/${key.claimId}.${key.ext}`;
    }
    case "message-image": {
      if (!UUID_RE.test(key.imageId)) {
        throw new Error(`storage: imageId is not a UUID: ${redact(key.imageId)}`);
      }
      if (!["jpg", "png", "webp"].includes(key.ext)) {
        throw new Error(`storage: unsupported message-image extension: ${redact(key.ext)}`);
      }
      return `schools/${schoolId}/messages/${key.imageId}.${key.ext}`;
    }
    case "student-photo": {
      if (!UUID_RE.test(key.studentId)) {
        throw new Error(`storage: studentId is not a UUID: ${redact(key.studentId)}`);
      }
      return `schools/${schoolId}/photos/students/${key.studentId}.jpg`;
    }
    case "student-photo-pending": {
      if (!UUID_RE.test(key.studentId)) throw new Error(`storage: studentId is not a UUID: ${redact(key.studentId)}`);
      return `schools/${schoolId}/photos/students-pending/${key.studentId}.jpg`;
    }
    case "staff-photo": {
      if (!UUID_RE.test(key.userId)) {
        throw new Error(`storage: userId is not a UUID: ${redact(key.userId)}`);
      }
      return `schools/${schoolId}/photos/staff/${key.userId}.jpg`;
    }
    case "website-photo": {
      if (!UUID_RE.test(key.photoId)) {
        throw new Error(`storage: photoId is not a UUID: ${redact(key.photoId)}`);
      }
      if (key.size !== "large" && key.size !== "thumb") {
        throw new Error(`storage: unsupported website-photo size: ${redact(String(key.size))}`);
      }
      return `schools/${schoolId}/website/${key.photoId}-${key.size}.jpg`;
    }
  }
}

export function importPrefixFor(schoolId: string, jobId: string): string {
  if (!UUID_RE.test(schoolId)) {
    throw new Error(`storage: schoolId is not a UUID: ${redact(schoolId)}`);
  }
  if (!UUID_RE.test(jobId)) {
    throw new Error(`storage: jobId is not a UUID: ${redact(jobId)}`);
  }
  return `schools/${schoolId}/imports/${jobId}/`;
}

// Defensive redaction for error messages — a bad path could plausibly
// contain user-supplied text and we don't want it in logs verbatim.
function redact(s: string): string {
  return s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-4)}` : "<short>";
}
