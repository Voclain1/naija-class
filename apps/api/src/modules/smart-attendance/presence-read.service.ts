import { Injectable } from "@nestjs/common";
import { Prisma, withTenant, type PresenceDay } from "@school-kit/db";
import type {
  PresenceDashboardDto, PresenceDashboardGroup, PresenceDayCsvQuery, PresenceEventCsvQuery, PresenceOperatorQuery,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { lagosToday } from "../id-cards/id-cards.service.js";
import { attendanceCsv, PRESENCE_CSV_LIMIT, requireCompleteExport } from "./presence-csv.js";
import { attendanceIdentities, eventActors } from "./presence-read-identity.js";
import { presenceDayScope } from "./presence-report.service.js";
import { audit, authorize, dayDto, eventDto } from "./smart-attendance.service.js";

const peopleHeaders = ["holder_id", "holder_kind", "display_name", "class_level", "class_arm", "staff_roles"];

@Injectable()
export class PresenceReadService {
  async dashboard(ctx: AuthContext, day: string): Promise<PresenceDashboardDto> {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, "presence.read");
      const now = new Date();
      const today = lagosToday(now);
      const [summary] = await db.$queryRaw<{ groups: PresenceDashboardGroup[]; sequenceExceptions: number }[]>`
        WITH counts AS (
          SELECT holder_kind AS kind,
            count(first_in)::int AS "checkedIn",
            count(*) FILTER (WHERE open_since IS NOT NULL AND
              (shift_close_until >= ${now} OR (shift_close_until IS NULL AND school_day = ${today}::date)))::int AS inside,
            count(*) FILTER (WHERE first_in IS NOT NULL AND arrival_cutoff IS NOT NULL
              AND first_in >= (CASE WHEN shift_end IS NULL THEN date_trunc('day', first_in + interval '1 hour')
                ELSE school_day::timestamp END + make_interval(mins => arrival_cutoff - 59)))::int AS late,
            coalesce(sum(completed_minutes), 0)::int AS "completedMinutes",
            count(*) FILTER (WHERE open_since IS NOT NULL AND
              (shift_close_until < ${now} OR (shift_close_until IS NULL AND school_day < ${today}::date)))::int AS "missingCheckout",
            count(*) FILTER (WHERE review_required)::int AS "reviewRequired"
          FROM presence_days WHERE school_id = ${ctx.schoolId} AND school_day = ${day}::date
          GROUP BY holder_kind
        )
        SELECT coalesce((SELECT jsonb_agg(counts) FROM counts), '[]'::jsonb) AS groups,
          (SELECT count(*)::int FROM presence_events WHERE school_id = ${ctx.schoolId}
            AND school_day = ${day}::date AND outcome IN ('ALREADY_IN','NO_OPEN_VISIT')) AS "sequenceExceptions"
      `;
      const groups = (["STUDENT", "STAFF"] as const).map((kind) => summary!.groups.find((group) => group.kind === kind) ?? {
        kind, checkedIn: 0, inside: 0, late: 0, completedMinutes: 0, missingCheckout: 0, reviewRequired: 0,
      });
      return { day, groups, sequenceExceptions: summary!.sequenceExceptions };
    });
  }

  async operators(ctx: AuthContext, query: PresenceOperatorQuery) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx);
      const terms = query.search.split(/\s+/).filter(Boolean);
      const rows = await db.user.findMany({
        where: { schoolId: ctx.schoolId, isActive: true, AND: terms.map((part) => ({
          OR: [{ firstName: { contains: part, mode: "insensitive" } }, { lastName: { contains: part, mode: "insensitive" } }],
        })) },
        select: { id: true, firstName: true, lastName: true },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { id: "asc" }], take: 51, skip: query.offset,
      });
      return { hasMore: rows.length > 50, data: rows.slice(0, 50).map(({ id, firstName, lastName }) => ({
        id, displayName: `${firstName} ${lastName}`,
      })) };
    });
  }

  async daysCsv(ctx: AuthContext, query: PresenceDayCsvQuery) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, "presence.export");
      const scope = presenceDayScope(ctx.schoolId, query, new Date());
      const rows = await db.$queryRaw<PresenceDay[]>`
        SELECT d.holder_id AS "holderId", d.holder_kind AS "holderKind", d.school_day AS "schoolDay",
          d.policy_version AS "policyVersion", d.first_in AS "firstIn", d.last_out AS "lastOut",
          d.open_since AS "openSince", d.completed_minutes AS "completedMinutes", d.review_required AS "reviewRequired",
          d.arrival_cutoff AS "arrivalCutoff", d.shift_end AS "shiftEnd", d.shift_close_until AS "shiftCloseUntil"
        ${scope} ORDER BY d.school_day, d.holder_kind, d.holder_id LIMIT ${PRESENCE_CSV_LIMIT + 1}
      `;
      requireCompleteExport(rows.length);
      const data = rows.map(dayDto);
      const identify = await attendanceIdentities(db, ctx.schoolId, data);
      await audit(db, ctx, "presence.days.csv_exported", ctx.schoolId, "presence_day", { ...query, rows: rows.length });
      return attendanceCsv(["school_day", ...peopleHeaders, "first_in", "last_out", "open_since", "completed_minutes",
        "late_minutes", "missing_checkout", "review_required", "policy_version"], data.map((row) => {
        const person = identify(row);
        return [row.schoolDay, row.holderId, row.holderKind, person.displayName, person.classLevel?.name, person.classArm?.name,
          person.staffRoles.map((role) => role.name).join("; "), row.firstIn, row.lastOut, row.openSince, row.completedMinutes,
          row.lateMinutes, row.missingCheckout, row.reviewRequired, row.policyVersion];
      }));
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async eventsCsv(ctx: AuthContext, query: PresenceEventCsvQuery) {
    return withTenant(ctx.schoolId, async (db) => {
      await authorize(db, ctx, "presence.export");
      const rows = await db.presenceEvent.findMany({ where: {
        schoolId: ctx.schoolId, holderKind: query.kind, holderId: query.holderId, stationId: query.stationId,
        outcome: query.outcome, schoolDay: { gte: new Date(query.from), lte: new Date(query.to) },
      }, take: PRESENCE_CSV_LIMIT + 1, orderBy: { ordinal: "asc" } });
      requireCompleteExport(rows.length);
      const data = rows.map(eventDto);
      const identify = await attendanceIdentities(db, ctx.schoolId, data);
      const actors = await eventActors(db, ctx.schoolId, data.map((row) => row.actorId));
      await audit(db, ctx, "presence.events.csv_exported", ctx.schoolId, "presence_event", { ...query, rows: rows.length });
      return attendanceCsv(["event_id", "school_day", ...peopleHeaders, "actor_id", "actor_display_name", "station_id",
        "action", "outcome", "reason", "reference_id", "captured_at", "received_at", "policy_version"], data.map((row) => {
        const person = identify(row);
        return [row.id, row.schoolDay, row.holderId, row.holderKind, person.displayName, person.classLevel?.name, person.classArm?.name,
          person.staffRoles.map((role) => role.name).join("; "), row.actorId, actors.get(row.actorId), row.stationId,
          row.action, row.outcome, row.reason, row.referenceId, row.capturedAt, row.receivedAt, row.policyVersion];
      }));
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
}
