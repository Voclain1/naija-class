"use client";
import { useRef, useState } from "react";

// Parent/student photo submission: JPEG, school approves before it goes live.
export function PhotoSubmit({ endpoint, title }: { endpoint: string; title: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function choose(file: File | undefined) {
    if (!file) return;
    setBusy(true); setState(null);
    try {
      // Re-encode any image the browser opens to JPEG passport size.
      const img = await createImageBitmap(file);
      const canvas = document.createElement("canvas");
      canvas.width = 420; canvas.height = 540;
      const ctx = canvas.getContext("2d")!;
      const scale = Math.max(420 / img.width, 540 / img.height);
      ctx.drawImage(img, (420 - img.width * scale) / 2, (540 - img.height * scale) / 2, img.width * scale, img.height * scale);
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.9));
      if (!blob) throw new Error("encode");
      const form = new FormData(); form.append("file", blob, "photo.jpg");
      const res = await fetch(endpoint, { method: "POST", body: form });
      if (!res.ok) throw new Error("upload");
      setState("Photo sent. The school will approve it before it shows.");
    } catch { setState("Could not send the photo. Try a clear JPG or PNG."); }
    finally { setBusy(false); }
  }
  return (
    <section className="flex flex-col gap-2 rounded-lg border bg-card p-4 shadow-sm">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      <p className="text-sm text-muted-foreground">Send a clear passport photo. The school approves it before it shows.</p>
      <button type="button" disabled={busy} onClick={() => input.current?.click()} className="min-h-11 self-start rounded-md border px-4 text-sm font-medium disabled:opacity-50">
        {busy ? "Sending…" : "Choose photo"}
      </button>
      <input ref={input} type="file" accept="image/*" className="sr-only" aria-label={title} onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = ""; }} />
      {state && <p className="text-sm">{state}</p>}
    </section>
  );
}
