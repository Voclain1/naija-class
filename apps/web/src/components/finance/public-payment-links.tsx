"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  BANK_TRANSFER_LIMITS, createPublicPaymentLinkSchema,
  type PublicPaymentLinkCreatedDto, type PublicPaymentLinkDto,
} from "@school-kit/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api-client";

const displayDate = (value: string) => new Date(value).toLocaleString("en-NG", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos",
}) + " WAT";

export function PublicPaymentLinks({ invoiceId, installments, payable, canWrite }: {
  invoiceId: string;
  installments: { id: string; paid: boolean }[];
  payable: boolean;
  canWrite: boolean;
}) {
  const path = `/finance/invoices/${encodeURIComponent(invoiceId)}/public-links`;
  const busyRef = useRef(false);
  const [links, setLinks] = useState<PublicPaymentLinkDto[]>();
  const [created, setCreated] = useState<PublicPaymentLinkCreatedDto>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revoking, setRevoking] = useState<string>();
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void apiFetch<PublicPaymentLinkDto[]>(path, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setLinks(data);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load payment links.");
    });
    return () => controller.abort();
  }, [path, refresh]);

  async function perform(action: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update the payment link.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const installmentId = String(fields.get("target") ?? "");
    const body = createPublicPaymentLinkSchema.safeParse({
      ...(installmentId ? { installmentId } : {}),
      validityDays: Number(fields.get("days")),
    });
    if (!body.success) return setError("Choose a payable target and a validity from 1 to 60 days.");
    void perform(async () => {
      const issued = await apiFetch<PublicPaymentLinkCreatedDto>(path, { method: "POST", body: body.data });
      setCreated(issued);
      setRefresh((n) => n + 1);
    });
  }

  function revoke(id: string) {
    void perform(async () => {
      const link = await apiFetch<PublicPaymentLinkDto>(`/finance/public-links/${encodeURIComponent(id)}/revoke`, { method: "POST" });
      setLinks((current) => current?.map((item) => item.id === link.id ? link : item));
      setCreated((current) => current?.id === link.id ? undefined : current);
      setRevoking(undefined);
      setNotice("Public payment link revoked.");
    });
  }

  const targetLabel = (id: string | null) => {
    if (!id) return "Whole invoice";
    const index = installments.findIndex((item) => item.id === id);
    return index < 0 ? "Instalment" : `Instalment ${index + 1}`;
  };
  const shareText = created && `SchoolKit school payment link (expires ${displayDate(created.expiresAt)}): ${created.url}`;

  return <section className="grid gap-4 rounded-xl border bg-card p-4 sm:p-6" aria-label="Public payment links">
    <div>
      <h2 className="text-lg font-semibold">Public payment links</h2>
      <p className="text-sm text-muted-foreground">Anyone with the link can view and pay the selected invoice or instalment. Share it only with the intended payer.</p>
    </div>
    {canWrite && payable && <form className="flex flex-wrap items-end gap-3" onSubmit={generate}>
      <label className="grid gap-1 text-sm font-medium">Payment target
        <select name="target" className="h-10 rounded-md border bg-background px-2">
          <option value="">Whole invoice</option>
          {installments.map((item, i) => !item.paid && <option key={item.id} value={item.id}>Instalment {i + 1}</option>)}
        </select>
      </label>
      <label className="grid gap-1 text-sm font-medium">Valid for (days)
        <Input name="days" className="w-28" type="number" min={1} max={BANK_TRANSFER_LIMITS.publicLinkMaxDays}
          step={1} defaultValue={BANK_TRANSFER_LIMITS.publicLinkDefaultDays} required />
      </label>
      <Button type="submit" disabled={busy}>Generate public payment link</Button>
    </form>}
    {created && <div className="grid gap-3 rounded-lg border bg-accent p-3">
      <p className="text-sm font-medium">Copy or share this private link now. SchoolKit can only show it when it is created.</p>
      <Input aria-label="New public payment link" value={created.url} readOnly onFocus={(e) => e.currentTarget.select()} />
      <p className="text-sm">Expires {displayDate(created.expiresAt)}.</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={() => void navigator.clipboard.writeText(created.url)
          .then(() => setNotice("Link copied.")).catch(() => setNotice("Select and copy the link from the field above."))}>Copy link</Button>
        <Button variant="outline" asChild><a href={`mailto:?subject=${encodeURIComponent("SchoolKit payment link")}&body=${encodeURIComponent(shareText!)}`}>Share by email</a></Button>
        <Button variant="outline" asChild><a href={`https://wa.me/?text=${encodeURIComponent(shareText!)}`} target="_blank" rel="noopener noreferrer">Share on WhatsApp</a></Button>
        <Button type="button" variant="ghost" onClick={() => setCreated(undefined)}>Hide link</Button>
      </div>
    </div>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error} <button className="underline" type="button" onClick={() => {
      setError("");
      setRefresh((n) => n + 1);
    }}>Refresh links</button></p>}
    {!links && !error && <p role="status" className="text-sm">Loading public links…</p>}
    {links?.length === 0 && <p className="text-sm text-muted-foreground">No public links have been issued.</p>}
    {!!links?.length && <ul className="divide-y">
      {links.map((link) => {
        const status = link.status === "ACTIVE" && Date.parse(link.expiresAt) <= Date.now() ? "EXPIRED" : link.status;
        return <li key={link.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
          <div>
            <p className="font-semibold">{targetLabel(link.installmentId)} · {status.toLowerCase()}</p>
            <p className="text-muted-foreground">Expires {displayDate(link.expiresAt)}</p>
          </div>
          {status === "ACTIVE" && canWrite && (revoking === link.id ? <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={busy} variant="destructive" onClick={() => revoke(link.id)}>Confirm revoke</Button>
            <Button type="button" variant="outline" onClick={() => setRevoking(undefined)}>Keep link</Button>
          </div> : <Button type="button" variant="outline" disabled={busy} onClick={() => setRevoking(link.id)}>Revoke link</Button>)}
        </li>;
      })}
    </ul>}
  </section>;
}
