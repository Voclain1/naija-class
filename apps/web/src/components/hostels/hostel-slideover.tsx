"use client";

// Hostel slideover (wave 8): house masters, rooms and beds, and — when a
// term is chosen on the list — who is in which bed this term, without
// losing the hostels list. Lazy-loaded on open from GET /hostels/:id (and
// /beds for the chosen term), the same server-gated reads the full hostel
// page uses. Rooms, fees, house masters and bed moves stay on the full
// page, linked from the footer; this panel only reads. With no term
// chosen the API reports beds taken as 0, so occupancy is not shown
// rather than shown as an invented zero.

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import {
  formatKobo,
  HOSTEL_GENDER_LABEL,
  type HostelBedDto,
  type HostelDto,
} from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { getHostel, listBeds } from "@/lib/hostels/hostels-api";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";

const CHARGE_LABEL = {
  OPEN: "Charge open",
  BILLED: "On invoice",
  VOID: "Charge void",
} as const;

export function HostelSlideover({
  hostelId,
  ids,
  termId,
  onClose,
  onStep,
}: {
  hostelId: string;
  /** Ids in the current hostels list, for Prev/Next and position. */
  ids: readonly string[];
  /** The term chosen on the list; "" when none is chosen. */
  termId: string;
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const [hostel, setHostel] = useState<HostelDto | null>(null);
  const [beds, setBeds] = useState<HostelBedDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const [detail, termBeds] = await Promise.all([
        getHostel(hostelId, termId || undefined),
        termId ? listBeds(hostelId, termId) : Promise.resolve(null),
      ]);
      if (loadSeq.current !== seq) return;
      setHostel(detail);
      setBeds(termBeds);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setHostel(null);
      setBeds(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This hostel could not be found. It may have been removed."
            : e.message
          : "Could not load this hostel. Try again.",
      );
    }
  }, [hostelId, termId]);

  useEffect(() => {
    setHostel(null);
    setBeds(null);
    void load();
  }, [load]);

  const current = hostel && hostel.id === hostelId ? hostel : null;
  const prev = adjacentId(ids, hostelId, -1);
  const next = adjacentId(ids, hostelId, 1);
  const full =
    !!termId && !!current && current.beds > 0 && current.taken >= current.beds;

  return (
    <DetailSlideover
      label="Hostel detail"
      eyebrow="Hostel"
      title={current ? current.name : "Hostel"}
      subtitle={
        current
          ? `${HOSTEL_GENDER_LABEL[current.forGender]} · ${current.rooms.length} ${current.rooms.length === 1 ? "room" : "rooms"} · ${current.beds} beds`
          : "Loading…"
      }
      status={
        current ? (
          <span className="flex flex-wrap gap-1.5">
            <Badge variant="outline">
              {current.fee > 0 ? `${formatKobo(current.fee)} a term` : "No fee"}
            </Badge>
            {termId ? (
              <Badge variant={full ? "warning" : "muted"}>
                {current.taken} of {current.beds} beds taken
                {full ? " — full" : ""}
              </Badge>
            ) : null}
          </span>
        ) : null
      }
      position={positionLabel(ids, hostelId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous hostel"
      nextLabel="Next hostel"
      onClose={onClose}
      footer={
        <Button asChild className="w-full">
          <Link href={`/hostels/${hostelId}${termId ? `?termId=${termId}` : ""}`}>
            Open full hostel page
          </Link>
        </Button>
      }
    >
      {error ? (
        <div className="space-y-3">
          <InlineAlert tone="destructive">{error}</InlineAlert>
          <Button type="button" variant="outline" onClick={() => void load()}>
            Try again
          </Button>
        </div>
      ) : !current ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading hostel…
        </p>
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="Hostel facts">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact label="For" value={HOSTEL_GENDER_LABEL[current.forGender]} />
              <Fact
                label="Fee"
                value={current.fee > 0 ? `${formatKobo(current.fee)} a term` : "No fee"}
              />
              <Fact
                label="House masters"
                value={
                  current.houseMasters.length > 0
                    ? current.houseMasters.map((m) => m.name).join(", ")
                    : "None yet"
                }
              />
              <Fact label="Beds" value={String(current.beds)} />
            </dl>
            {!termId ? (
              <p className="mt-3 text-muted-foreground">
                Choose a term on the list to see how full this hostel is and
                who is in each bed.
              </p>
            ) : null}
          </section>

          <section aria-label="Rooms" className="space-y-2">
            <h3 className="font-semibold">Rooms</h3>
            {current.rooms.length === 0 ? (
              <p className="text-muted-foreground">No rooms yet.</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {current.rooms.map((room) => (
                  <li
                    key={room.id}
                    className="flex items-baseline justify-between gap-3 p-3"
                  >
                    <span className="min-w-0 break-words font-medium">
                      {room.name}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {termId
                        ? `${room.taken} of ${room.beds} beds taken`
                        : `${room.beds} beds`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {termId ? (
            <section aria-label="Boarders this term" className="space-y-2">
              <h3 className="font-semibold">
                Boarders this term{beds ? ` (${beds.length})` : ""}
              </h3>
              {!beds ? (
                <p className="text-muted-foreground">Loading boarders…</p>
              ) : beds.length === 0 ? (
                <p className="text-muted-foreground">
                  Nobody has a bed in this hostel this term.
                </p>
              ) : (
                <ul className="divide-y rounded-md border">
                  {beds.map((bed) => (
                    <li key={bed.id} className="space-y-0.5 p-3">
                      <p className="break-words font-medium">
                        {bed.studentName}
                      </p>
                      <p className="break-words text-muted-foreground">
                        {bed.admissionNumber}
                        {bed.classArm ? ` · ${bed.classArm}` : ""} ·{" "}
                        {bed.roomName}, bed {bed.bedNumber}
                        {bed.charge
                          ? ` · ${CHARGE_LABEL[bed.charge.status]} (${formatKobo(bed.charge.amount)})`
                          : ""}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : null}
        </div>
      )}
    </DetailSlideover>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">
        {label}
      </dt>
      <dd className="break-words">{value}</dd>
    </div>
  );
}
