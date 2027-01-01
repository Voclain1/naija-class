"use client";

// Transport route slideover (wave 8): vehicle, driver, stops in order and
// — when a term is chosen on the list — who has a place this term, without
// losing the routes list. Lazy-loaded on open from GET /transport/routes/:id
// (and /places for the chosen term), the same server-gated reads the full
// route page uses. Stops, fees and places are edited on the full page,
// linked from the footer; this panel only reads. With no term chosen the
// API reports placesTaken as 0, so occupancy is simply not shown rather
// than shown as an invented zero.

import { Loader2 } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import {
  formatKobo,
  formatMinuteOfDay,
  type TransportPlaceDto,
  type TransportRouteDto,
} from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";
import { getRoute, listPlaces } from "@/lib/transport/transport-api";

const CHARGE_LABEL = {
  OPEN: "Charge open",
  BILLED: "On invoice",
  VOID: "Charge void",
} as const;

export function TransportRouteSlideover({
  routeId,
  ids,
  termId,
  onClose,
  onStep,
}: {
  routeId: string;
  /** Ids in the current routes list, for Prev/Next and position. */
  ids: readonly string[];
  /** The term chosen on the list; "" when none is chosen. */
  termId: string;
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const [route, setRoute] = useState<TransportRouteDto | null>(null);
  const [places, setPlaces] = useState<TransportPlaceDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    try {
      const [detail, termPlaces] = await Promise.all([
        getRoute(routeId, termId || undefined),
        termId ? listPlaces(routeId, termId) : Promise.resolve(null),
      ]);
      if (loadSeq.current !== seq) return;
      setRoute(detail);
      setPlaces(termPlaces);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setRoute(null);
      setPlaces(null);
      setError(
        e instanceof ApiError
          ? e.status === 404
            ? "This route could not be found. It may have been removed."
            : e.message
          : "Could not load this route. Try again.",
      );
    }
  }, [routeId, termId]);

  useEffect(() => {
    setRoute(null);
    setPlaces(null);
    void load();
  }, [load]);

  const current = route && route.id === routeId ? route : null;
  const prev = adjacentId(ids, routeId, -1);
  const next = adjacentId(ids, routeId, 1);
  const full =
    !!termId && !!current && current.seats > 0 && current.placesTaken >= current.seats;
  const stops = current
    ? [...current.stops].sort((a, b) => a.position - b.position)
    : [];

  return (
    <DetailSlideover
      label="Transport route detail"
      eyebrow="Transport route"
      title={current ? current.name : "Route"}
      subtitle={
        current
          ? `${current.vehicle ? `${current.vehicle.plate} · ${current.vehicle.seats} seats` : "No vehicle yet"} · ${current.driver ? current.driver.name : "No driver yet"}`
          : "Loading…"
      }
      status={
        current ? (
          <span className="flex flex-wrap gap-1.5">
            <Badge variant="outline">
              {current.fee > 0 ? `${formatKobo(current.fee)} a term` : "Free"}
            </Badge>
            {termId ? (
              <Badge variant={full ? "warning" : "muted"}>
                {current.placesTaken} of {current.seats} seats taken
                {full ? " — full" : ""}
              </Badge>
            ) : null}
          </span>
        ) : null
      }
      position={positionLabel(ids, routeId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous route"
      nextLabel="Next route"
      onClose={onClose}
      footer={
        <Button asChild className="w-full">
          <Link href={`/transport/routes/${routeId}${termId ? `?termId=${termId}` : ""}`}>
            Open full route page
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
          <Loader2 className="h-4 w-4 animate-spin" /> Loading route…
        </p>
      ) : (
        <div className="space-y-6 text-sm">
          <section aria-label="Route facts">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
              <Fact
                label="Vehicle"
                value={
                  current.vehicle
                    ? `${current.vehicle.plate} (${current.vehicle.seats} seats)`
                    : "None yet"
                }
              />
              <Fact
                label="Driver"
                value={
                  current.driver ? (
                    <>
                      {current.driver.name}
                      {current.driver.phone ? (
                        <>
                          {" · "}
                          <a
                            href={`tel:${current.driver.phone}`}
                            className="text-primary hover:underline"
                          >
                            {current.driver.phone}
                          </a>
                        </>
                      ) : null}
                    </>
                  ) : (
                    "None yet"
                  )
                }
              />
              <Fact
                label="Fee"
                value={current.fee > 0 ? `${formatKobo(current.fee)} a term` : "Free"}
              />
              <Fact
                label="Stops"
                value={`${stops.length} ${stops.length === 1 ? "stop" : "stops"}`}
              />
            </dl>
            {!termId ? (
              <p className="mt-3 text-muted-foreground">
                Choose a term on the list to see how full this route is and
                who has a place.
              </p>
            ) : null}
          </section>

          <section aria-label="Stops" className="space-y-2">
            <h3 className="font-semibold">Stops, in order</h3>
            {stops.length === 0 ? (
              <p className="text-muted-foreground">No stops yet.</p>
            ) : (
              <ol className="divide-y rounded-md border">
                {stops.map((stop, index) => (
                  <li
                    key={stop.id}
                    className="flex items-baseline justify-between gap-3 p-3"
                  >
                    <span className="min-w-0 break-words">
                      <span className="text-muted-foreground">{index + 1}. </span>
                      {stop.name}
                    </span>
                    {stop.pickupMinute !== null ? (
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {formatMinuteOfDay(stop.pickupMinute)}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ol>
            )}
          </section>

          {termId ? (
            <section aria-label="Places this term" className="space-y-2">
              <h3 className="font-semibold">
                Places this term{places ? ` (${places.length})` : ""}
              </h3>
              {!places ? (
                <p className="text-muted-foreground">Loading places…</p>
              ) : places.length === 0 ? (
                <p className="text-muted-foreground">
                  Nobody has a place on this route this term.
                </p>
              ) : (
                <ul className="divide-y rounded-md border">
                  {places.map((place) => (
                    <li key={place.id} className="space-y-0.5 p-3">
                      <p className="break-words font-medium">
                        {place.studentName}
                      </p>
                      <p className="break-words text-muted-foreground">
                        {place.admissionNumber}
                        {place.classArm ? ` · ${place.classArm}` : ""} ·{" "}
                        {place.stopName}
                        {place.charge
                          ? ` · ${CHARGE_LABEL[place.charge.status]} (${formatKobo(place.charge.amount)})`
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
