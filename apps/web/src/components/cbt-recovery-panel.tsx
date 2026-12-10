"use client";

import { useRef, useState } from "react";
import { CBT_RECOVERY_MAX_PAYLOAD_CHARS, cbtRecoveryFileSchema, type CbtCandidateRowDto, type CbtRecoveryResultDto } from "@school-kit/types";
import { ApiError, apiFetch } from "@/lib/api-client";
import { Button } from "@/components/ui/button";

type Result = { index: number; result: CbtRecoveryResultDto } | { index: number; error: string };

export function CbtRecoveryPanel({ id, candidates, onImported }: { id: string; candidates: CbtCandidateRowDto[] | null; onImported: () => void }) {
  const [files, setFiles] = useState<File[]>([]);
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const candidateById = new Map(candidates?.map((candidate) => [candidate.studentId, candidate]));
  const importing = useRef(false);

  async function run() {
    if (importing.current || !files.length) return;
    importing.current = true;
    setBusy(true);
    setResults([]);
    let imported = false;
    try {
      for (const [offset, file] of files.entries()) {
        const index = offset + 1;
        try {
          if (file.size > CBT_RECOVERY_MAX_PAYLOAD_CHARS * 6 + 1024) throw new Error();
          const data = cbtRecoveryFileSchema.parse(JSON.parse(await file.text()));
          const result = await apiFetch<CbtRecoveryResultDto>(`/cbt/sittings/${encodeURIComponent(id)}/recover-answers`, { method: "POST", body: data });
          imported ||= result.stored > 0;
          setResults((items) => [...items, { index, result }]);
        } catch (error) {
          setResults((items) => [...items, { index, error: error instanceof ApiError
            ? "The school could not accept this file. Check that it came from an unlocked computer for this exam, and try again."
            : "Choose an unedited signed JSON file exported by the exam computer." }]);
        }
      }
      if (imported) onImported();
    } finally {
      importing.current = false;
      setBusy(false);
    }
  }

  return <section className="min-w-0 space-y-3 rounded-xl border bg-card p-4" aria-labelledby="cbt-import-heading">
    <h2 id="cbt-import-heading" className="text-base font-semibold">Import answers from a computer</h2>
    <p className="text-sm text-muted-foreground">Use signed files from Save a copy on the exam computer. Importing the same file twice changes nothing.</p>
    <label className="block text-sm font-medium">Recovery files
      <input className="mt-1 block w-full min-w-0 text-sm" type="file" multiple accept=".json,application/json" disabled={busy}
        onChange={(event) => { setFiles(Array.from(event.target.files ?? [])); setResults([]); }} />
    </label>
    <Button type="button" disabled={busy || !files.length} onClick={() => void run()}>{busy ? "Importing…" : "Import signed files"}</Button>
    <ul aria-live="polite" className="space-y-2">
      {results.map((entry) => <li key={entry.index} className="border-t pt-2 text-sm">
        <strong>File {entry.index}</strong>
        {"error" in entry ? <p role="alert" className="text-destructive">{entry.error}</p>
          : <><p>{entry.result.stored} stored · {entry.result.alreadyStored} already stored · {entry.result.rejected} rejected</p>
            <ul className="mt-1 space-y-1 text-muted-foreground">{entry.result.results.map((row, i) => <li key={i} className="break-all">
              {candidateLabel(candidateById.get(row.studentId))} · Copy {row.seq} · {row.outcome === "REJECTED"
                ? row.reason === "NOT_ON_REGISTER" ? "Student is not on this exam register" : "Answer is not recognised for this exam"
                : row.outcome === "STORED" ? "Stored" : "Already stored"}
            </li>)}</ul></>}
      </li>)}
    </ul>
  </section>;
}

function candidateLabel(candidate: CbtCandidateRowDto | undefined): string {
  if (!candidate) return "Candidate unavailable";
  return `${candidate.firstName} ${candidate.lastName} · ${candidate.admissionNumber}`;
}
