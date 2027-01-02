// Typed scope keys for objects we store on behalf of a tenant.
//
// Why a discriminated union, not a raw path: every method on
// StorageDriver takes (schoolId, key) and asks the driver to derive the
// actual storage path. There is no API for "give me the object at this
// raw path" — that would be a path-traversal foot-gun ("schools/A/.../
// /schools/B/..."). New blob kinds require adding a case here AND to
// pathFor() in storage.utils.ts, so a casual caller cannot bypass the
// layout.
export type StorageObjectKey =
  | { kind: "import-source"; jobId: string }
  | { kind: "import-error-report"; jobId: string }
  // Phase 2 / Slice 5 — the rendered report-card PDF. Layout:
  // schools/<schoolId>/report-cards/<termId>/<studentId>.pdf
  | { kind: "report-card"; termId: string; studentId: string }
  // Flexibility 2.0 — one PDF per issued revision, never overwritten by a later
  // revision. Layout: schools/<schoolId>/report-cards/<termId>/<studentId>/r<revision>.pdf
  | { kind: "report-card-revision"; termId: string; studentId: string; revision: number }
  // Phase 3 / Slice 7 — HTML payment receipt. Layout:
  // schools/<schoolId>/receipts/<paymentId>.html
  | { kind: "payment-receipt"; paymentId: string }
  // Phase 3 / Slice 13 — user-uploaded expense receipt (photo or scanned
  // invoice). Layout: schools/<schoolId>/expenses/<expenseId>/receipt
  // Deliberately NO file extension in the path — unlike payment-receipt
  // (always .html), the upload can be JPEG/PNG/PDF and the object's
  // Content-Type (set from the upload's mimetype at put() time) is what
  // tells the browser how to render it, not the URL. Adding an `ext` field
  // here would require persisting it back on the Expense row just so a
  // later get()/signUrl()/delete() call could reconstruct the same key —
  // an extensionless path avoids that entirely.
  | { kind: "expense-receipt"; expenseId: string }
  // Phase 3 / Payroll CP3 — HTML payslip. Layout:
  // schools/<schoolId>/payslips/<payrollItemId>.html
  // Same shape as payment-receipt: always .html, canonical path persisted
  // on PayrollItem.payslipUrl, signed on demand for viewing.
  | { kind: "payroll-payslip"; payrollItemId: string }
  // Visual/UX overhaul initiative — school branding logo. Layout:
  // schools/<schoolId>/logo.<ext>
  // Deliberately EXTENSION-BEARING, unlike expense-receipt — two reasons:
  // (1) the filesystem (dev) driver's put() discards contentType entirely
  // (no metadata sidecar — see filesystem-storage.driver.ts), so
  // DevStorageController's contentTypeFor() can ONLY recover the right
  // Content-Type from the path extension; an extensionless key would
  // silently serve every dev-uploaded logo as octet-stream (the same gap
  // expense-receipt has, tracked in docs/deferred.md — this key avoids it
  // rather than reproducing it). (2) a logo is a mutable "current branding"
  // singleton, not an immutable historical record, so re-uploads with a
  // different image format need the OLD extensioned object deleted
  // explicitly (schools.service.ts's uploadLogo does this) — an
  // extensionless key would just self-overwrite, but we've chosen the
  // extension-bearing shape for reason (1) above, so cleanup is on us.
  | { kind: "school-logo"; ext: "png" | "jpg" | "webp" }
  // Phase 7 / CP2 — the original curriculum document a teacher uploaded.
  // Layout: schools/<schoolId>/curriculum/<documentId>/source
  //
  // EXTENSIONLESS, following expense-receipt rather than school-logo. The two
  // reasons school-logo needed an extension do not apply: this object is never
  // rendered inline by a browser (the retrievable artefact is the CHUNKS, not
  // the file — the file is kept so a teacher can re-download what they sent),
  // and it is immutable, so there is no re-upload-with-a-different-format case
  // needing an explicit delete of the old key. A re-upload is a new document
  // with a new id.
  | { kind: "curriculum-document"; documentId: string }
  // Phase 9 / CP1 — a PDF copy of a report (docs/modules/phase-9.md §8).
  // Layout: schools/<schoolId>/report-exports/<exportId>.pdf
  //
  // WITH an extension, following school-logo: the dev filesystem driver keeps
  // no Content-Type, and DevStorageController recovers it from the extension
  // so the download opens as a PDF. Short-lived: deleted with its row by the
  // daily clean-up after 24 hours.
  | { kind: "report-export"; exportId: string }
  // Phase 9 / CP3.2 — a document attached to a health record, today a
  // vaccination card (docs/modules/phase-9.md §10 CP3-D7, F1). Layout:
  // schools/<schoolId>/health/<documentId>.<ext>
  //
  // WITH an extension, like school-logo and report-export: the dev driver
  // keeps no Content-Type and recovers it from the extension. The id is the
  // owning row's id (one document per vaccination), and a replacement with a
  // different type deletes the old object first. Read only through a
  // short-lived signed URL, after the caller's access to the record is
  // checked. See private-file.ts for the type check.
  | { kind: "health-document"; documentId: string; ext: PrivateFileExt }
  // Phase 9 / CP4.2 — a student's photo or PDF answer (Q8). Private, F1-typed,
  // read through a five-minute link after the reader's access is checked.
  | { kind: "submission-file"; fileId: string; ext: PrivateFileExt }
  // Phase 9 / CP6.3 — a library resource PDF (CP6-D7). Private, F1-typed (PDF
  // only), read through a five-minute link after the reader's level is checked.
  | { kind: "library-resource"; resourceId: string; ext: "pdf" }
  // Phase 9 / CP7 — a document sent with an admission application. Private;
  // read only by owner, admin and Admissions officers through a short link.
  | { kind: "admission-document"; documentId: string; ext: PrivateFileExt }
  // Direct Bank Transfer — a parent's proof of transfer (PNG, JPEG or PDF only;
  // the sniffer refuses WebP here). Private; read only through a five-minute
  // signed link issued after the reviewer's role is checked, and audited.
  | { kind: "bank-transfer-proof"; claimId: string; ext: "jpg" | "png" | "pdf" }
  // Phase 9 / CP8.2 — an image on a private message. Private, typed by its
  // bytes (images only); read through a five-minute link by those who can
  // see the conversation, deleted with it.
  | { kind: "message-image"; imageId: string; ext: "jpg" | "png" | "webp" }
  // 2026-10-19 — passport photos for students and staff, for ID cards and the
  // places a photo already shows (docs/modules/id-cards-and-store.md §2).
  // Layout: schools/<schoolId>/photos/{students|staff}/<id>.jpg
  //
  // Always JPEG: the browser and the app crop to passport shape and encode
  // JPEG before sending, and the API refuses any other bytes. One object per
  // person, so a new photo overwrites the old in place (the extension never
  // changes, unlike school-logo). Private; read through short-lived links.
  | { kind: "student-photo"; studentId: string }
  | { kind: "student-photo-pending"; studentId: string }
  | { kind: "staff-photo"; userId: string }
  // 2026-10-22 — a photo on the school's public website
  // (docs/modules/school-website.md). Layout:
  // schools/<schoolId>/website/<photoId>-{large|thumb}.jpg. Always JPEG: the
  // browser resizes and re-encodes before sending, which also drops the
  // file's location data. Not public in the bucket: the page signs a
  // short-lived link on each visit.
  | { kind: "website-photo"; photoId: string; size: "large" | "thumb" };

// The file types a private upload may be (F1). Decided from the file's own
// first bytes, never from the name or the browser's declared type.
export type PrivateFileExt = "jpg" | "png" | "webp" | "pdf";

export type StorageDriverKind = "filesystem" | "r2";

// Output of put*: every driver returns the SAME shape — the canonical
// storage path string (e.g. "schools/<id>/imports/<jobId>/source.csv").
// Persisted on ImportJob.sourceFileUrl. Drivers do NOT return absolute
// filesystem paths or signed URLs from put* — those come from sign*.
export type StoragePath = string;

// Input for put*. We accept a Node Buffer because the multipart upload
// produces one (file size is capped at 5 MB by slice-6 controller, so
// in-memory is fine). Slice 7 may stream large error-report CSVs back
// to R2 with a separate streaming overload.
export type StorageBody = Buffer;

export interface StorageDriver {
  /**
   * Persist a tenant-scoped object. Returns the canonical storage path
   * (the same layout for every driver — see storage.utils.ts/pathFor).
   *
   * Drivers MUST validate that schoolId and key components are UUIDs
   * (or otherwise safe identifiers) before touching the underlying
   * store. A driver that accepts a slash-containing schoolId is broken.
   */
  put(
    schoolId: string,
    key: StorageObjectKey,
    body: StorageBody,
    contentType: string,
    contentDisposition?: string,
  ): Promise<StoragePath>;

  /**
   * Read a tenant-scoped object as a Buffer. Slice 6's validate worker
   * reads via this method (5 MB ceiling, in-memory is fine). Slice 7
   * may add a streaming variant.
   */
  get(schoolId: string, key: StorageObjectKey): Promise<Buffer>;

  /**
   * Produce a short-lived URL the admin's browser can fetch directly.
   * For the filesystem driver in dev this is a path the api will serve
   * over a tenant-checked endpoint (slice 6 does not yet expose such an
   * endpoint — the bad-rows download is built in cp3 and goes through
   * the api). For R2 in prod this is a presigned URL with the configured
   * TTL.
   */
  signUrl(
    schoolId: string,
    key: StorageObjectKey,
    ttlSeconds: number,
  ): Promise<string>;

  /**
   * Delete a single object. No-op if it doesn't exist (idempotent).
   */
  delete(schoolId: string, key: StorageObjectKey): Promise<void>;

  /**
   * Delete every object under a tenant + jobId prefix. Used on
   * DELETE /imports/:jobId to clean up R2 / local disk in one call.
   * Slice 7's commit cleanup uses the same method.
   */
  deleteImportPrefix(schoolId: string, jobId: string): Promise<void>;

  /**
   * Sentinel — returned by storage.utils.ts/pathFor for testing. Allows
   * a unit test to assert the canonical path layout without touching
   * either backend. Not part of the runtime hot path.
   */
  readonly kind: StorageDriverKind;
}
