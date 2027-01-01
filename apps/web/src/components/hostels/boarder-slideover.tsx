"use client";

// Boarding boarder slideover (wave 8): one boarder's room and bed from the
// house master's boarders list, without leaving the boarding page. There
// is no single-boarder endpoint and none is invented: the panel reads the
// row the boarders list already loaded from the server-gated
// GET /boarding/hostels/:id/boarders, so it shows exactly what that list
// shows — including the sickbay's sent-home-today flag and nothing more
// about it (owner, §15.8: never the complaint, action or medicine).
// Exeats and the visitor log stay on the boarding page below the list.

import {
  HOSTEL_GENDER_LABEL,
  type HouseBoardersDto,
} from "@school-kit/types";

import { DetailSlideover } from "@/components/shared/detail-slideover";
import { Badge } from "@/components/ui/badge";
import { adjacentId, positionLabel } from "@/lib/slideover/detail-slideover";

type Boarder = HouseBoardersDto["boarders"][number];

export function BoarderSlideover({
  boarder,
  boarders,
  hostel,
  termName,
  onClose,
  onStep,
}: {
  /** The open boarder, from the already-loaded boarders list. */
  boarder: Boarder;
  /** The full boarders list, for Prev/Next and position (by bed id). */
  boarders: readonly Boarder[];
  hostel: HouseBoardersDto["hostel"];
  termName: string | null;
  onClose: () => void;
  onStep: (bedId: string) => void;
}) {
  const ids = boarders.map((b) => b.bedId);
  const prev = adjacentId(ids, boarder.bedId, -1);
  const next = adjacentId(ids, boarder.bedId, 1);

  return (
    <DetailSlideover
      label="Boarder detail"
      eyebrow={`Boarder · ${hostel.name}`}
      title={boarder.studentName}
      subtitle={`${boarder.admissionNumber}${boarder.classArm ? ` · ${boarder.classArm}` : ""}`}
      status={
        boarder.sentHomeToday ? (
          <Badge variant="warning">Sent home by the sickbay today</Badge>
        ) : null
      }
      position={positionLabel(ids, boarder.bedId)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous boarder"
      nextLabel="Next boarder"
      onClose={onClose}
    >
      <div className="space-y-6 text-sm">
        <section aria-label="Boarder facts">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
            <div className="min-w-0">
              <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                Hostel
              </dt>
              <dd className="break-words">
                {hostel.name} ({HOSTEL_GENDER_LABEL[hostel.forGender]})
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                Room and bed
              </dt>
              <dd className="break-words">
                {boarder.roomName}, bed {boarder.bedNumber}
              </dd>
            </div>
            {boarder.classArm ? (
              <div className="min-w-0">
                <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                  Class
                </dt>
                <dd className="break-words">{boarder.classArm}</dd>
              </div>
            ) : null}
            {termName ? (
              <div className="min-w-0">
                <dt className="text-xs uppercase tracking-wide text-muted-foreground">
                  Term
                </dt>
                <dd className="break-words">{termName}</dd>
              </div>
            ) : null}
          </dl>
        </section>
        <p className="text-muted-foreground">
          Exeats and visitors for this boarder are kept on the boarding page,
          below the boarders list.
        </p>
      </div>
    </DetailSlideover>
  );
}
