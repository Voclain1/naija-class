import { defaultArmFor } from "@school-kit/db";
import { NotFoundError, ValidationError } from "@school-kit/types";

// Class arms are optional extras (JSS 2A, SS 1 Gold). Every level is seeded
// with one default arm ("Basic 1" -> "Basic 1A", code "<level>-a"), so
// naming the LEVEL is always enough to place a student: import rows, the
// single add and the bulk add all resolve a level to its default arm here,
// creating that arm first if a school somehow has a level without one
// (deleted arm, pre-seed school). Nobody should have to create an arm by
// hand before adding students.

// Structural minimum so both a tenant PrismaClient and a transaction
// client satisfy it without casts at call sites.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ArmDb = { classArm: any; classLevel: any };

export interface ArmLike {
  id: string;
  name: string;
  code: string;
  isActive: boolean;
  classLevelId: string;
}
export interface LevelLike {
  id: string;
  name: string;
  code: string;
  isActive: boolean;
}

export type ClassResolution =
  | { kind: "arm"; armId: string; levelCode: string }
  | { kind: "create-default"; level: LevelLike }
  | { kind: "error"; message: string };

/** "Basic 1", "Basic1" and "basic-1" are the same class; so are JS/JSS,
 *  SS/SSS and Basic/Primary, which schools use interchangeably. */
export function normalizeClassName(raw: string): string {
  const base = raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return base
    .replace(/^basic/, "primary")
    .replace(/^js(?=\d)/, "jss")
    .replace(/^ss(?=\d)/, "sss");
}

export function resolveClassInput(
  levels: LevelLike[],
  arms: ArmLike[],
  raw: string,
): ClassResolution {
  const key = normalizeClassName(raw);
  const levelCodeOf = (arm: ArmLike) =>
    levels.find((l) => l.id === arm.classLevelId)?.code ?? "";

  // An exact arm name/code wins — that is how extra arms are chosen.
  // Exact first: "Crèche A" and the seeded "CrècheA" normalize identically,
  // and the exact spelling must not become ambiguous.
  const exact = arms.filter(
    (a) => a.name.trim().toLowerCase() === raw.trim().toLowerCase()
      || a.code.trim().toLowerCase() === raw.trim().toLowerCase(),
  );
  const armMatches = exact.length > 0 ? exact : arms.filter(
    (a) => normalizeClassName(a.name) === key || normalizeClassName(a.code) === key,
  );
  if (armMatches.length > 1) {
    return { kind: "error", message: `Class "${raw}" is ambiguous — ${armMatches.length} arms share that name. Rename one, or use the exact arm name.` };
  }
  if (armMatches.length === 1) {
    const [arm] = armMatches;
    if (!arm.isActive) return { kind: "error", message: `Class "${raw}" is not active.` };
    return { kind: "arm", armId: arm.id, levelCode: levelCodeOf(arm) };
  }

  // Otherwise the value names a level: use its default arm.
  const levelMatches = levels.filter(
    (l) => normalizeClassName(l.name) === key || normalizeClassName(l.code) === key,
  );
  if (levelMatches.length === 0) {
    return { kind: "error", message: `Class "${raw}" not found. Check Settings → Academic → Class Levels for the exact name.` };
  }
  if (levelMatches.length > 1) {
    return { kind: "error", message: `Class "${raw}" is ambiguous — ${levelMatches.length} levels share that name.` };
  }
  const [level] = levelMatches;
  if (!level.isActive) return { kind: "error", message: `Class "${raw}" is not active.` };

  const levelArms = arms.filter((a) => a.classLevelId === level.id && a.isActive);
  const fallback = defaultArmForLevel(level, levelArms);
  if (fallback) return { kind: "arm", armId: fallback.id, levelCode: level.code };
  if (levelArms.length > 1) {
    return {
      kind: "error",
      message: `"${level.name}" has ${levelArms.length} arms (${levelArms.map((a) => a.name).join(", ")}). Use the arm name for this row.`,
    };
  }
  return { kind: "create-default", level };
}

/** The level's default arm: the seeded "<level>-a" arm, or its only arm. */
export function defaultArmForLevel(level: LevelLike, activeArms: ArmLike[]): ArmLike | null {
  const seeded = activeArms.find(
    (a) => normalizeClassName(a.code) === normalizeClassName(`${level.code}-a`),
  );
  if (seeded) return seeded;
  return activeArms.length === 1 ? activeArms[0] : null;
}

/**
 * The default arm for a level, created on the spot if the level has none.
 * Runs inside the caller's tenant transaction.
 */
export async function ensureDefaultArm(
  db: ArmDb,
  schoolId: string,
  level: LevelLike,
): Promise<{ id: string; code: string }> {
  const arms = await db.classArm.findMany({
    where: { classLevelId: level.id },
    select: { id: true, name: true, code: true, isActive: true, classLevelId: true },
  });
  const active = arms.filter((a) => a.isActive);
  const existing = defaultArmForLevel(level, active);
  if (existing) return { id: existing.id, code: level.code };
  if (active.length > 1) {
    throw new ValidationError(
      "CLASS_ARM_REQUIRED",
      `"${level.name}" has ${active.length} arms. Choose the arm for this student.`,
    );
  }
  // A deactivated default arm is reactivated rather than duplicated (its
  // code is unique per level, so creating a second would clash anyway).
  const seeded = defaultArmFor(level);
  const inactiveDefault = arms.find(
    (a) => normalizeClassName(a.code) === normalizeClassName(seeded.code),
  );
  if (inactiveDefault) {
    await db.classArm.update({ where: { id: inactiveDefault.id }, data: { isActive: true } });
    return { id: inactiveDefault.id, code: level.code };
  }
  try {
    const created = await db.classArm.create({
      data: { schoolId, classLevelId: level.id, name: seeded.name, code: seeded.code },
      select: { id: true },
    });
    return { id: created.id, code: level.code };
  } catch (e) {
    // A parallel row created it first (import commit runs rows in parallel
    // transactions): take theirs.
    if ((e as { code?: string }).code !== "P2002") throw e;
    const winner = await db.classArm.findFirst({
      where: { classLevelId: level.id, code: seeded.code },
      select: { id: true },
    });
    if (!winner) throw e;
    return { id: winner.id, code: level.code };
  }
}

/** Placement by level id (single/bulk add): default arm, created if absent. */
export async function ensureDefaultArmForLevelId(
  db: ArmDb,
  schoolId: string,
  classLevelId: string,
): Promise<{ id: string; code: string }> {
  const level = await db.classLevel.findUnique({
    where: { id: classLevelId },
    select: { id: true, name: true, code: true, isActive: true },
  });
  if (!level) throw new NotFoundError("Class level not found.");
  if (!level.isActive) {
    throw new ValidationError("INACTIVE_CLASS_LEVEL", "Cannot enroll a student into an inactive class.");
  }
  return ensureDefaultArm(db, schoolId, level);
}
