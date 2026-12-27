"use client";

import { Download, FileSpreadsheet, Loader2, Upload } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useRef, useState } from "react";

import { IMPORT_WIZARD_STEPS, WizardStepper } from "@/components/shared/wizard-stepper";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { uploadStudentsCsv } from "@/lib/imports/api";
import { saveUploadResponse } from "@/lib/imports/session";
import { withBasePath } from "@/lib/base-path";

// /students/import — Slice 6 cp4 step 1.
//
// File picker + drag-drop. On success, navigates to the mapping step.
// Inline error states match the API's documented error codes
// (FILE_TOO_LARGE, TOO_MANY_ROWS, INVALID_CSV, AMBIGUOUS_HEADERS).
//
// We accept CSV, TSV, TXT, Excel (.xlsx), Word (.docx) and PDF, and
// several files at once (one list per class). The server sniffs the real
// format from the file contents; `accept` is only a friendly picker
// filter, the real check is always server-side.
export default function ImportStudentsUploadPage() {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);

  const handleFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      setBusy(true);
      setErrorCode(null);
      setErrorMessage(null);
      setFileName(
        files.length === 1 ? (files[0]?.name ?? "") : `${files.length} files`,
      );
      try {
        const res = await uploadStudentsCsv(files);
        // Park the headers + sample rows so the mapping page can render
        // without an extra fetch — see lib/imports/session.ts for why.
        saveUploadResponse(res);
        router.push(`/students/import/${res.jobId}/mapping`);
      } catch (e) {
        if (e instanceof ApiError) {
          setErrorCode(e.code);
          setErrorMessage(e.message);
        } else {
          setErrorCode("NETWORK_ERROR");
          setErrorMessage(
            "Could not reach the server. Check your connection and try again.",
          );
        }
        setBusy(false);
      }
    },
    [router],
  );

  const onPick = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = [...(e.target.files ?? [])];
      if (files.length > 0) void handleFiles(files);
      // Reset so the same file can be re-picked after an error.
      e.target.value = "";
    },
    [handleFiles],
  );

  const onDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragOver(false);
      const files = [...e.dataTransfer.files];
      if (files.length > 0) void handleFiles(files);
    },
    [handleFiles],
  );

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <WizardStepper steps={IMPORT_WIZARD_STEPS} currentStep={1} title="Import students" />
      <p className="text-sm text-muted-foreground">
        Upload your student list as CSV, Excel, Word or PDF — one file, or
        one file per class. You&apos;ll map columns on the next screen, then
        review what&apos;s ready to import.
      </p>

      <div className="flex items-center justify-between rounded-md border bg-muted/30 px-4 py-3">
        <div className="flex items-center gap-3">
          <FileSpreadsheet className="h-5 w-5 text-muted-foreground" />
          <div className="flex flex-col text-sm">
            <span className="font-medium">Not sure where to start?</span>
            <span className="text-xs text-muted-foreground">
              Download the template, fill in your students, then upload it
              here.
            </span>
            {/*
              Slice 8 cp2 sub-line CTA — handles the case where an admin
              clicked "Import" from the students roster but actually
              wanted guardians. Quiet inline link, not a banner — the
              primary path is still students.
            */}
            <Link
              href="/guardians/import"
              className="mt-1 text-xs text-muted-foreground underline-offset-2 hover:underline"
            >
              Importing guardians instead? Use the guardian import wizard →
            </Link>
            {/*
              Slice 10 cp3 sub-line CTA — symmetric with the guardian one
              above, for the admin who clicked "Import" from the wrong
              roster but actually wants to bulk-invite teachers.
            */}
            <Link
              href="/staff/import"
              className="text-xs text-muted-foreground underline-offset-2 hover:underline"
            >
              Importing teachers instead? Use the staff import wizard →
            </Link>
          </div>
        </div>
        <Button asChild variant="outline" size="sm">
          <a href={withBasePath("/students-import-template.csv")} download>
            <Download className="mr-1 h-4 w-4" />
            Template CSV
          </a>
        </Button>
      </div>

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        className={`flex flex-col items-center justify-center gap-3 rounded-md border-2 border-dashed p-12 text-center transition-colors ${
          dragOver
            ? "border-primary bg-primary/5"
            : "border-input bg-muted/20"
        }`}
      >
        <Upload className="h-8 w-8 text-muted-foreground" />
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">
            Drag &amp; drop your student list here, or click to browse
          </p>
          <p className="text-xs text-muted-foreground">
            CSV, Excel, Word, PDF or text · up to 5&nbsp;MB per file · 10,000 rows max
          </p>
        </div>
        <input
          ref={inputRef}
          type="file"
          accept=".csv,.tsv,.txt,.xlsx,.docx,.pdf,text/csv,text/tab-separated-values,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf"
          multiple
          onChange={onPick}
          className="hidden"
          aria-label="Choose student list files"
        />
        <Button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={busy}
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {busy ? "Uploading…" : "Choose file"}
        </Button>
        {fileName && busy && (
          <p className="text-xs text-muted-foreground">{fileName}</p>
        )}
      </div>

      {errorCode && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm">
          <p className="font-medium text-destructive">
            {humanizeErrorCode(errorCode)}
          </p>
          <p className="mt-1 text-sm text-destructive/90">{errorMessage}</p>
          {fileName && (
            <p className="mt-1 text-xs text-muted-foreground">
              File: <span className="font-mono">{fileName}</span>
            </p>
          )}
        </div>
      )}

      <div className="flex justify-start">
        <Button variant="ghost" asChild>
          <Link href="/students">Cancel</Link>
        </Button>
      </div>
    </div>
  );
}

function humanizeErrorCode(code: string): string {
  switch (code) {
    case "FILE_TOO_LARGE":
      return "File is too large";
    case "TOO_MANY_ROWS":
      return "Too many rows in this file";
    case "INVALID_CSV":
      return "We couldn't read this file";
    case "INVALID_FILE_FORMAT":
      return "We couldn't read this file";
    case "AMBIGUOUS_HEADERS":
      return "Duplicate column headers in your file";
    case "INVALID_UPLOAD":
      return "We couldn't read the uploaded file";
    case "NETWORK_ERROR":
      return "Couldn't reach the server";
    default:
      return "Upload failed";
  }
}
