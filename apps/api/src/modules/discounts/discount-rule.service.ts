import { Injectable } from "@nestjs/common";

import { withTenant, type PrismaClient } from "@school-kit/db";
import {
  NotFoundError,
  ValidationError,
  type CreateDiscountRuleInput,
  type CreateSiblingDiscountRulesInput,
  type CreateSiblingDiscountRulesResponseDto,
  type DiscountRuleDto,
  type SiblingStudentDto,
  type UpdateDiscountRuleInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";

interface RequestContext {
  ipAddress: string | null;
}

const AUDIT = {
  create: "discount-rule.create",
  update: "discount-rule.update",
  deactivate: "discount-rule.deactivate",
} as const;

const DISCOUNT_RULE_SELECT = {
  id: true,
  schoolId: true,
  studentId: true,
  name: true,
  feeItemId: true,
  feeCategoryId: true,
  duration: true,
  termId: true,
  academicYearId: true,
  discountType: true,
  value: true,
  active: true,
  createdBy: true,
  createdAt: true,
  updatedAt: true,
} as const;

@Injectable()
export class DiscountRuleService {
  async findAll(
    authCtx: AuthContext,
    options: {
      studentId?: string;
      feeItemId?: string;
      feeCategoryId?: string;
      includeInactive?: boolean;
    } = {},
  ): Promise<DiscountRuleDto[]> {
    return withTenant(authCtx.schoolId, async (db) => {
      return db.discountRule.findMany({
        where: {
          schoolId: authCtx.schoolId,
          ...(options.studentId ? { studentId: options.studentId } : {}),
          ...(options.feeItemId ? { feeItemId: options.feeItemId } : {}),
          ...(options.feeCategoryId ? { feeCategoryId: options.feeCategoryId } : {}),
          ...(options.includeInactive ? {} : { active: true }),
        },
        select: DISCOUNT_RULE_SELECT,
        orderBy: { createdAt: "desc" },
      });
    });
  }

  async findById(authCtx: AuthContext, id: string): Promise<DiscountRuleDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.discountRule.findUnique({
        where: { id },
        select: DISCOUNT_RULE_SELECT,
      });
      if (!row) throw new NotFoundError("Discount rule not found.");
      return row;
    });
  }

  async create(
    authCtx: AuthContext,
    dto: CreateDiscountRuleInput,
    reqCtx: RequestContext,
  ): Promise<DiscountRuleDto> {
    return withTenant(authCtx.schoolId, (db) =>
      this.createInTransaction(db, authCtx, dto, reqCtx),
    );
  }

  private async createInTransaction(
    db: PrismaClient,
    authCtx: AuthContext,
    dto: CreateDiscountRuleInput,
    reqCtx: RequestContext,
    auditMetadata: Record<string, unknown> = {},
  ): Promise<DiscountRuleDto> {
    // Defence-in-depth: re-check the XOR invariant beyond Zod.
    if ((!!dto.feeItemId) === (!!dto.feeCategoryId)) {
      throw new ValidationError(
        "SCOPE_INVARIANT",
        "Exactly one of feeItemId or feeCategoryId must be set.",
      );
    }

    await validateEntities(db, authCtx.schoolId, dto);

    const created = await db.discountRule.create({
      data: {
        schoolId: authCtx.schoolId,
        studentId: dto.studentId,
        name: dto.name,
        feeItemId: dto.feeItemId ?? null,
        feeCategoryId: dto.feeCategoryId ?? null,
        duration: dto.duration,
        termId: dto.termId ?? null,
        academicYearId: dto.academicYearId ?? null,
        discountType: dto.discountType,
        // FULL_WAIVER has no value; service enforces null regardless of DTO content.
        value: dto.discountType === "FULL_WAIVER" ? null : (dto.value ?? null),
        createdBy: authCtx.userId,
      },
      select: DISCOUNT_RULE_SELECT,
    });

    // audit_logs has FORCE RLS — basePrisma without the school GUC set would be
    // blocked. All audit writes in this service must go through withTenant.
    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action: AUDIT.create,
        entityType: "discount_rule",
        entityId: created.id,
        ipAddress: reqCtx.ipAddress,
        metadata: {
          studentId: dto.studentId,
          discountType: dto.discountType,
          duration: dto.duration,
          name: dto.name,
          ...auditMetadata,
        },
      },
    });

    return created;
  }

  /**
   * The anchor student's siblings (#634): other students in this school who
   * share at least one guardian. Read-only preview for the discounts screen,
   * so the bursar sees exactly who would receive a sibling rule before
   * anything is written. Names only — no guardian details leave here.
   */
  async listSiblings(
    authCtx: AuthContext,
    studentId: string,
  ): Promise<SiblingStudentDto[]> {
    if (!studentId) {
      throw new ValidationError("STUDENT_REQUIRED", "Choose a student first.");
    }
    return withTenant(authCtx.schoolId, async (db) => {
      const anchor = await db.student.findUnique({
        where: { id: studentId },
        select: { schoolId: true },
      });
      if (!anchor || anchor.schoolId !== authCtx.schoolId) {
        throw new NotFoundError("Student not found in this school.");
      }
      const siblings = await siblingStudents(db, authCtx.schoolId, studentId);
      return siblings.map(toSiblingDto);
    });
  }

  /**
   * Sibling discount (#634): one ordinary per-student rule for each sibling
   * (and the anchor too when includeAnchor is set), all in this one tenant
   * transaction. Anyone who already holds an active rule with the same name
   * and scope is skipped and named, so pressing twice never stacks two
   * copies of the same discount on one child. Values are basis points or
   * kobo exactly as the single-rule path validates them; the snapshot
   * engine and its stacking cap are untouched.
   */
  async createForSiblings(
    authCtx: AuthContext,
    dto: CreateSiblingDiscountRulesInput,
    reqCtx: RequestContext,
  ): Promise<CreateSiblingDiscountRulesResponseDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const anchor = await db.student.findUnique({
        where: { id: dto.studentId },
        select: { id: true, schoolId: true, firstName: true, middleName: true, lastName: true, admissionNumber: true },
      });
      if (!anchor || anchor.schoolId !== authCtx.schoolId) {
        throw new NotFoundError("Student not found in this school.");
      }
      const siblings = await siblingStudents(db, authCtx.schoolId, dto.studentId);
      const targets = dto.includeAnchor ? [anchor, ...siblings] : siblings;
      if (targets.length === 0) {
        throw new ValidationError(
          "NO_SIBLINGS",
          "No siblings are linked to this student through a shared guardian yet. Link the children to the same guardian first.",
        );
      }

      const created: DiscountRuleDto[] = [];
      const skipped: CreateSiblingDiscountRulesResponseDto["skipped"] = [];
      for (const target of targets) {
        const duplicate = await db.discountRule.findFirst({
          where: {
            schoolId: authCtx.schoolId,
            studentId: target.id,
            name: dto.name,
            active: true,
            feeItemId: dto.feeItemId ?? null,
            feeCategoryId: dto.feeCategoryId ?? null,
            duration: dto.duration,
            termId: dto.termId ?? null,
            academicYearId: dto.academicYearId ?? null,
          },
          select: { id: true },
        });
        if (duplicate) {
          skipped.push({
            studentId: target.id,
            studentName: studentName(target),
            reason: `Already has an active "${dto.name}" discount, so no second copy was added.`,
          });
          continue;
        }
        created.push(
          await this.createInTransaction(
            db,
            authCtx,
            { ...dto, studentId: target.id },
            reqCtx,
            { siblingOfStudentId: dto.studentId },
          ),
        );
      }
      return { created, skipped };
    });
  }

  async update(
    authCtx: AuthContext,
    id: string,
    dto: UpdateDiscountRuleInput,
    reqCtx: RequestContext,
  ): Promise<DiscountRuleDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.discountRule.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) throw new NotFoundError("Discount rule not found.");

      const updated = await db.discountRule.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.value !== undefined ? { value: dto.value } : {}),
        },
        select: DISCOUNT_RULE_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.update,
          entityType: "discount_rule",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: dto,
        },
      });

      return updated;
    });
  }

  async deactivate(
    authCtx: AuthContext,
    id: string,
    reqCtx: RequestContext,
  ): Promise<void> {
    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.discountRule.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) throw new NotFoundError("Discount rule not found.");

      await db.discountRule.update({
        where: { id },
        data: { active: false },
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.deactivate,
          entityType: "discount_rule",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: {},
        },
      });
    });
  }
}

async function validateEntities(
  db: PrismaClient,
  schoolId: string,
  dto: CreateDiscountRuleInput,
): Promise<void> {
  const student = await db.student.findUnique({
    where: { id: dto.studentId },
    select: { schoolId: true },
  });
  if (!student || student.schoolId !== schoolId) {
    throw new NotFoundError("Student not found in this school.");
  }

  if (dto.feeItemId) {
    const item = await db.feeItem.findUnique({
      where: { id: dto.feeItemId },
      select: { schoolId: true },
    });
    if (!item || item.schoolId !== schoolId) {
      throw new NotFoundError("Fee item not found in this school.");
    }
  }

  if (dto.feeCategoryId) {
    const cat = await db.feeCategory.findUnique({
      where: { id: dto.feeCategoryId },
      select: { schoolId: true },
    });
    if (!cat || cat.schoolId !== schoolId) {
      throw new NotFoundError("Fee category not found in this school.");
    }
  }

  if (dto.termId) {
    const term = await db.term.findUnique({
      where: { id: dto.termId },
      select: { schoolId: true },
    });
    if (!term || term.schoolId !== schoolId) {
      throw new ValidationError("SCOPE_NOT_FOUND", "Term not found in this school.");
    }
  }

  if (dto.academicYearId) {
    const year = await db.academicYear.findUnique({
      where: { id: dto.academicYearId },
      select: { schoolId: true },
    });
    if (!year || year.schoolId !== schoolId) {
      throw new ValidationError("SCOPE_NOT_FOUND", "Academic year not found in this school.");
    }
  }
}

type SiblingRow = {
  id: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  admissionNumber: string;
};

function studentName(row: SiblingRow): string {
  return [row.firstName, row.middleName, row.lastName].filter(Boolean).join(" ");
}

function toSiblingDto(row: SiblingRow): SiblingStudentDto {
  return {
    studentId: row.id,
    studentName: studentName(row),
    admissionNumber: row.admissionNumber,
  };
}

/**
 * Students sharing a guardian with the anchor, inside this school only.
 * Two bounded queries (guardian ids, then their other children) — never a
 * whole-roster scan, however big the school.
 */
async function siblingStudents(
  db: PrismaClient,
  schoolId: string,
  anchorStudentId: string,
): Promise<SiblingRow[]> {
  const links = await db.studentGuardian.findMany({
    where: { schoolId, studentId: anchorStudentId },
    select: { guardianId: true },
  });
  if (links.length === 0) return [];
  const siblingLinks = await db.studentGuardian.findMany({
    where: {
      schoolId,
      guardianId: { in: links.map((link) => link.guardianId) },
      studentId: { not: anchorStudentId },
    },
    select: { studentId: true },
  });
  const ids = [...new Set(siblingLinks.map((link) => link.studentId))];
  if (ids.length === 0) return [];
  return db.student.findMany({
    where: { schoolId, id: { in: ids } },
    select: {
      id: true,
      firstName: true,
      middleName: true,
      lastName: true,
      admissionNumber: true,
    },
    orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
  });
}
