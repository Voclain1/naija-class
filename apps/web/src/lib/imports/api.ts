// Typed wrappers around the Phase 1 / Slice 6 CSV-import endpoints.
//
// Two endpoints break the apiFetch JSON convention:
//   - upload is multipart/form-data (apiFetch passes FormData through and
//     lets the browser set the Content-Type boundary)
//   - bad-rows.csv returns a text/csv blob, fetched with apiFetchResponse and
//     triggered as a browser download via an in-memory <a> click
//
// Everything else is a plain JSON call through apiFetch.

import type {
  ApplyGuardianImportMappingInput,
  ApplyStudentImportMappingInput,
  ApplyTeacherImportMappingInput,
  ImportCommitAcceptedResponse,
  ImportJobDto,
  ImportMappingAcceptedResponse,
  ImportUploadResponse,
} from "@school-kit/types";

import { apiFetch, apiFetchResponse } from "../api-client";

// POST /imports/students/upload — multipart upload.
//
// We don't reuse apiFetch because it forces application/json. The browser
// MUST set Content-Type for multipart/form-data so the boundary is
// generated correctly — passing it manually would break the parse.
// Students accept several files at once (one Word/Excel list per class)
// and several formats (CSV, TSV, TXT, XLSX, DOCX, PDF); the server
// normalizes them into one import. Guardians/teachers stay single-file.
export async function uploadStudentsCsv(
  files: File[],
): Promise<ImportUploadResponse> {
  const form = new FormData();
  for (const file of files) form.append("file", file);
  return apiFetch<ImportUploadResponse>("/imports/students/upload", {
    method: "POST",
    body: form,
  });
}

// POST /imports/guardians/upload — slice 8 cp1. Same multipart contract as
// the students upload; the server sets type=GUARDIANS on the ImportJob row.
export async function uploadGuardiansCsv(
  file: File,
): Promise<ImportUploadResponse> {
  return uploadImportCsv("/imports/guardians/upload", file);
}

// POST /imports/teachers/upload — slice 10 cp2. Same multipart contract as
// the students / guardians uploads; the server sets type=TEACHERS on the
// ImportJob row. Each committed row becomes an Invitation with
// roleKey="teacher" (invite-only — profiles are created after acceptance).
export async function uploadTeachersCsv(
  file: File,
): Promise<ImportUploadResponse> {
  return uploadImportCsv("/imports/teachers/upload", file);
}

// Shared multipart upload helper. All three wizards' upload step call this
// with the right path; everything else (auth header, error envelope
// decoding, ApiError wrapping) is identical.
async function uploadImportCsv(
  path: string,
  file: File,
): Promise<ImportUploadResponse> {
  const form = new FormData();
  form.append("file", file);
  return apiFetch<ImportUploadResponse>(path, { method: "POST", body: form });
}

export function applyStudentsImportMapping(
  jobId: string,
  input: ApplyStudentImportMappingInput,
): Promise<ImportMappingAcceptedResponse> {
  return apiFetch<ImportMappingAcceptedResponse>(
    `/imports/${jobId}/mapping`,
    { method: "POST", body: input },
  );
}

// Same endpoint as the student mapping — the server dispatches the
// per-type Zod schema off the loaded job's `type`. Two TypeScript-level
// wrappers because the columnMapping target-field enum differs;
// at the network layer they're identical POST bodies.
export function applyGuardiansImportMapping(
  jobId: string,
  input: ApplyGuardianImportMappingInput,
): Promise<ImportMappingAcceptedResponse> {
  return apiFetch<ImportMappingAcceptedResponse>(
    `/imports/${jobId}/mapping`,
    { method: "POST", body: input },
  );
}

// Same endpoint as the student / guardian mapping — the server dispatches
// the per-type Zod schema off the loaded job's `type`. A third TypeScript-
// level wrapper because the columnMapping target-field enum differs; at the
// network layer it's an identical POST body.
export function applyTeachersImportMapping(
  jobId: string,
  input: ApplyTeacherImportMappingInput,
): Promise<ImportMappingAcceptedResponse> {
  return apiFetch<ImportMappingAcceptedResponse>(
    `/imports/${jobId}/mapping`,
    { method: "POST", body: input },
  );
}

export function getImportJob(jobId: string): Promise<ImportJobDto> {
  return apiFetch<ImportJobDto>(`/imports/${jobId}`, { method: "GET" });
}

export function deleteImportJob(jobId: string): Promise<void> {
  return apiFetch<void>(`/imports/${jobId}`, { method: "DELETE" });
}

// POST /imports/:jobId/commit — fire-and-forget enqueue.
//
// 202 on success with status=COMMITTING; the /done page polls
// GET /imports/:jobId to learn when status flips to COMPLETED or FAILED.
// 409 JOB_NOT_IN_READY_STATE if the job has already been committed (or is
// otherwise not in READY) — the preview-page guard makes this unreachable
// in normal use; we still surface the error cleanly if it happens.
export function triggerImportCommit(
  jobId: string,
): Promise<ImportCommitAcceptedResponse> {
  return apiFetch<ImportCommitAcceptedResponse>(`/imports/${jobId}/commit`, {
    method: "POST",
  });
}

// GET /imports/:jobId/bad-rows.csv — triggers a browser download.
//
// We fetch the bytes (so we can attach the Authorization header) and feed
// them into an in-memory <a download> click. Returns the byte count so the
// caller can surface a "downloaded N KB" toast if desired.
export async function downloadBadRowsCsv(jobId: string): Promise<void> {
  return downloadCsvByPath(
    `/imports/${jobId}/bad-rows.csv`,
    `import-${jobId}-bad-rows.csv`,
  );
}

// GET /imports/:jobId/error-report.csv — same shape as bad-rows.csv, but
// returns the post-COMMIT persisted error report (validate-time bad rows +
// commit-time race-condition failures). 409 NO_ERROR_REPORT if the import
// completed cleanly; the /done page only renders the download link when
// hasErrorReport is true, so that branch is unreachable in normal use.
export async function downloadErrorReportCsv(jobId: string): Promise<void> {
  return downloadCsvByPath(
    `/imports/${jobId}/error-report.csv`,
    `import-${jobId}-error-report.csv`,
  );
}

// Shared CSV-download helper. Exists because Authorization-headered binary
// downloads can't use a plain <a href> — the browser doesn't forward the
// header. The blob fetch + in-memory <a download> click is the only
// browser-native way that preserves auth. Both bad-rows and error-report
// run through this; the only thing that differs is the URL and the
// fallback filename if Content-Disposition is missing.
async function downloadCsvByPath(
  path: string,
  fallbackFilename: string,
): Promise<void> {
  const response = await apiFetchResponse(path, { method: "GET" });

  const blob = await response.blob();
  // Parse the filename from Content-Disposition; fall back to the
  // caller-supplied default if the header is missing (shouldn't happen —
  // the controller always sets it).
  const cd = response.headers.get("Content-Disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(cd);
  const filename = match?.[1] ?? fallbackFilename;

  const url = window.URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.URL.revokeObjectURL(url);
}
