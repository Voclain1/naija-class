import { PATH_METADATA } from "@nestjs/common/constants";
import { ModulesContainer } from "@nestjs/core";
import { Test, type TestingModule } from "@nestjs/testing";
import { SYSTEM_ROLE_SEEDS } from "@school-kit/db";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AppModule } from "../app.module.js";
import { PERMISSIONS_METADATA_KEY } from "../common/auth/permissions.decorator";

type RoleKey = "owner" | "admin" | "teacher" | "bursar" | "health_officer" | "librarian" | "house_master" | "storekeeper" | "admission_officer" | "principal" | "head_teacher" | "vice_principal" | "assistant_head_teacher" | "hod_coordinator" | "exam_officer" | "guidance_counsellor" | "secretary" | "inbox_officer";
type NamedFunction = { readonly name: string; toString(): string };

type RouteGate = {
  route: string;
  permissions: string[];
  assertedRoles: RoleKey[] | null;
  serviceMethod: string | null;
};

// health_officer: Phase 9 / CP3.1 (docs/modules/phase-9.md §10 CP3-D1).
// librarian: Phase 9 / CP6.1 (§14 CP6-D8). house_master: CP6b.1 (§15.8).
const STAFF_ROLE_KEYS: RoleKey[] = ["owner", "admin", "teacher", "bursar", "health_officer", "librarian", "house_master", "storekeeper", "admission_officer", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "hod_coordinator", "exam_officer", "guidance_counsellor", "secretary", "inbox_officer"];

// I2 exceptions are design contracts, not a generic allowlist. Every entry is
// grouped by the narrower authorization rule that justifies it. The test below
// is deliberately two-sided: a disagreement not named here fails as
// undocumented, while an entry that no longer occurs fails as stale.
const I2_DESIGN_EXCEPTIONS = [
  {
    name: "superseded report-card PDFs are an owner and admin recovery view",
    reason:
      "GET /report-cards/:id/versions/:revision/pdf serves a previously issued version of a card after a reopen or correction. Teachers read the current card; reaching earlier issued versions is a records decision for the owner and admins, so the in-service role gate is deliberately narrower than report-card.read (2026-12-10).",
    disagreements: [
      "ReportCardsController.revisionPdfUrl -> ReportCardService.getRevisionPdfUrl: teacher holds report-card.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
    ],
  },
  {
    name: "what parents are shown of the store is the school's call",
    reason:
      "PUT /store/settings decides whether parents see the store's price list. Everyone with store.read may read the setting beside the list it governs, but changing what families see is a decision for the owner and admins, not the storekeeper or the bursar who run the store (2026-10-19).",
    disagreements: [
      "StoreController.updateSettings -> StorePricesService.updateSettings: bursar holds store.read but is rejected by [owner, admin]",
      "StoreController.updateSettings -> StorePricesService.updateSettings: storekeeper holds store.read but is rejected by [owner, admin]",
    ],
  },
  {
    name: "teacher academic context comes from the scoped teacher surface",
    reason:
      "The general academic-structure routes are operator CRUD. Teachers receive only the arms, levels, subjects, and class-subject relationships in their own assignments through GET /teacher-scope/me; allowing these general routes would bypass that Q3a boundary.",
    disagreements: [
      "ClassLevelsController.list -> ClassLevelsService.list: teacher holds class-level.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
      "ClassLevelsController.findById -> ClassLevelsService.findById: teacher holds class-level.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
      "ClassArmsController.listForLevel -> ClassArmsService.listForLevel: teacher holds class-arm.read but is rejected by [owner, admin, bursar, principal, head_teacher, vice_principal]",
      "ClassArmsController.list -> ClassArmsService.list: teacher holds class-arm.read but is rejected by [owner, admin, bursar, principal, head_teacher, vice_principal]",
      "ClassArmsController.findById -> ClassArmsService.findById: teacher holds class-arm.read but is rejected by [owner, admin, bursar, principal, head_teacher, vice_principal]",
      "SubjectsController.list -> SubjectsService.list: teacher holds subject.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
      "SubjectsController.findById -> SubjectsService.findById: teacher holds subject.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
      "ClassSubjectsController.listForLevel -> ClassSubjectsService.listForLevel: teacher holds class-subject.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
      "ClassSubjectsController.findById -> ClassSubjectsService.findById: teacher holds class-subject.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
    ],
  },
  {
    name: "teacher roster reads use the assigned-arm PII-minimised endpoint",
    reason:
      "GET /students is the school-wide admin roster, and GET /students/:id includes guardian phone and email. Teachers instead use GET /teacher-scope/me/arms/:armId/students, which verifies the assigned arm and deliberately omits guardian contacts and other unnecessary PII.",
    disagreements: [
      "StudentsController.list -> StudentsService.list: teacher holds student.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
      "StudentsController.findById -> StudentsService.findById: teacher holds student.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
    ],
  },
  {
    name: "teacher enrollment reads cannot use unscoped admin routes",
    reason:
      "The general enrollment list permits school-wide filters and the by-id route accepts any enrollment id; neither verifies the caller's assigned arms. A teacher's roster context is delivered through the scoped teacher surface instead.",
    disagreements: [
      "EnrollmentsController.list -> EnrollmentsService.list: teacher holds enrollment.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
      "EnrollmentsController.findById -> EnrollmentsService.findById: teacher holds enrollment.read but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
    ],
  },
  {
    name: "teacher assignments use the self-scoped endpoint",
    reason:
      "TeacherAssignmentsController is explicitly the admin 'who teaches what' CRUD surface. Teachers receive only their own assignments through GET /teacher-scope/me, so the general list and arbitrary by-id read correctly remain owner/admin-only.",
    disagreements: [
      "TeacherAssignmentsController.list -> TeacherAssignmentsService.list: teacher holds teacher-assignment.read but is rejected by [owner, admin]",
      "TeacherAssignmentsController.findById -> TeacherAssignmentsService.findById: teacher holds teacher-assignment.read but is rejected by [owner, admin]",
    ],
  },
  {
    name: "principal notes remain principal actions",
    reason:
      "Teachers hold report-card.comment for the separate form-teacher-comment path. The arm-wide principal note is intentionally owner/admin-only, and an existing workflow regression test requires even the form teacher to be rejected.",
    disagreements: [
      "ReportCardsController.principalNote -> ReportCardWorkflowService.editPrincipalNote: teacher holds report-card.comment but is rejected by [owner, admin, principal, head_teacher, vice_principal]",
    ],
  },
  {
    name: "teacher-self endpoints require a teacher principal",
    reason:
      "These endpoints derive their result from the caller's teacher assignments and are intentionally unavailable to a pure owner/admin, who uses the general CRUD surfaces. The role gate is any-of, so an owner/admin who also holds teacher still passes; this exception preserves that dual-role behavior.",
    disagreements: [
      "TeacherScopeController.getMyScope -> TeacherScopeService.getMyScope: owner holds teacher-assignment.read but is rejected by [teacher]",
      "TeacherScopeController.getMyScope -> TeacherScopeService.getMyScope: admin holds teacher-assignment.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: owner holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: admin holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: principal holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: head_teacher holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: vice_principal holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: assistant_head_teacher holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: exam_officer holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: guidance_counsellor holds student.read but is rejected by [teacher]",
      "TeacherScopeController.getMyArmRoster -> TeacherScopeService.getMyArmRoster: secretary holds student.read but is rejected by [teacher]",
      // Phase 8 / CP4 (docs/modules/phase-8.md §18 D37/D38): "my timetable" is the
      // caller's own lessons and form classes. The owner holds timetable.own.read
      // only through the wildcard and uses the builder instead; admin does not hold it.
      "TeacherTimetableController.myTimetable -> TimetableTeacherReader.getMyTimetable: owner holds timetable.own.read but is rejected by [teacher]",
    ],
  },
] as const;

function routeMethods(instance: object): string[] {
  const proto = Object.getPrototypeOf(instance) as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto).filter((name) => {
    const fn = proto[name];
    return typeof fn === "function" && Reflect.getMetadata(PATH_METADATA, fn) !== undefined;
  });
}

function permissionsFor(instance: object, method: string): string[] {
  const fn = (Object.getPrototypeOf(instance) as Record<string, unknown>)[method] as object;
  const permissions = Reflect.getMetadata(PERMISSIONS_METADATA_KEY, fn);
  return Array.isArray(permissions) ? permissions.filter((value): value is string => typeof value === "string") : [];
}

const sourceFiles = new Map<string, ts.SourceFile>();

function indexSourceFiles(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      indexSourceFiles(path);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts")) {
      const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const statement of source.statements) {
        if (ts.isClassDeclaration(statement) && statement.name) sourceFiles.set(statement.name.text, source);
      }
    }
  }
}

function stringArray(node: ts.Expression, source: ts.SourceFile): string[] | null {
  let value = node;
  if (ts.isIdentifier(value)) {
    const identifier = value.text;
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === identifier && declaration.initializer) {
          value = declaration.initializer;
        }
      }
    }
  }
  while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value)) {
    value = value.expression;
  }
  if (!ts.isArrayLiteralExpression(value)) return null;
  const values = value.elements.map((element) => (ts.isStringLiteral(element) ? element.text : null));
  return values.every((item): item is string => item !== null) ? values : null;
}

// The role gate a service method asserts, following the calls it makes into
// its own class's methods, into functions declared in its file, and into the
// services injected through its constructor (`this.sittings.resolveScope`).
// Many services gate in a private helper or a sibling service rather than at
// the top of the public method; without following those calls, such routes
// looked ungated and their role lists were never cross-checked. That is how a
// role list could lock a role out of a permission it holds without this spec
// noticing, the shape of the three bursar bugs (deferred-archive.md,
// "RECURRING PATTERN").
type ClassInfo = {
  source: ts.SourceFile;
  methods: Map<string, ts.Block>;
  functions: Map<string, ts.Block>;
  injected: Map<string, string>;
};

const classInfoCache = new Map<string, ClassInfo | null>();

function classInfo(className: string): ClassInfo | null {
  if (classInfoCache.has(className)) return classInfoCache.get(className)!;
  const source = sourceFiles.get(className);
  let info: ClassInfo | null = null;
  if (source) {
    info = { source, methods: new Map(), functions: new Map(), injected: new Map() };
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
        info.functions.set(statement.name.text, statement.body);
      }
      if (ts.isClassDeclaration(statement) && statement.name?.text === className) {
        for (const member of statement.members) {
          if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.body) {
            info.methods.set(member.name.text, member.body);
          }
          if (ts.isConstructorDeclaration(member)) {
            for (const param of member.parameters) {
              if (ts.isIdentifier(param.name) && param.type && ts.isTypeReferenceNode(param.type)) {
                info.injected.set(param.name.text, param.type.typeName.getText(source));
              }
            }
          }
        }
      }
    }
  }
  classInfoCache.set(className, info);
  return info;
}

function assertedRoles(ctor: NamedFunction, methodName: string): RoleKey[] | null {
  if (!sourceFiles.has(ctor.name)) throw new Error(`Could not locate source for ${ctor.name}`);
  const result: { found: boolean; roles: string[] | null } = { found: false, roles: null };
  const seen = new Set<ts.Block>();

  const inspectBody = (info: ClassInfo, body: ts.Block) => {
    if (seen.has(body) || result.found) return;
    seen.add(body);
    const inspect = (child: ts.Node) => {
      if (result.found) return;
      if (ts.isCallExpression(child)) {
        const callee = child.expression;
        if (ts.isIdentifier(callee) && callee.text === "assertUserActiveAndHasOneOf" && child.arguments[1]) {
          result.found = true;
          result.roles = stringArray(child.arguments[1], info.source);
          return;
        }
        if (ts.isIdentifier(callee) && info.functions.has(callee.text)) {
          inspectBody(info, info.functions.get(callee.text)!);
        }
        if (ts.isPropertyAccessExpression(callee)) {
          const target = callee.expression;
          // this.helper(...)
          if (target.kind === ts.SyntaxKind.ThisKeyword && info.methods.has(callee.name.text)) {
            inspectBody(info, info.methods.get(callee.name.text)!);
          }
          // this.injectedService.method(...)
          if (
            ts.isPropertyAccessExpression(target) &&
            target.expression.kind === ts.SyntaxKind.ThisKeyword &&
            info.injected.has(target.name.text)
          ) {
            const other = classInfo(info.injected.get(target.name.text)!);
            const body = other?.methods.get(callee.name.text);
            if (other && body) inspectBody(other, body);
          }
        }
      }
      ts.forEachChild(child, inspect);
    };
    inspect(body);
  };

  const info = classInfo(ctor.name)!;
  const start = info.methods.get(methodName);
  if (start) inspectBody(info, start);
  if (result.found && !result.roles) {
    throw new Error(`${ctor.name}.${methodName} has a role gate whose allowed roles could not be resolved`);
  }
  const roles = result.roles;
  if (!roles) return null;
  const invalid = roles.filter((role) => !STAFF_ROLE_KEYS.includes(role as RoleKey));
  if (invalid.length > 0) throw new Error(`${ctor.name}.${methodName} asserts unknown role(s): ${invalid.join(", ")}`);
  return roles as RoleKey[];
}

function serviceCalls(controller: object, methodName: string): Array<{ ctor: NamedFunction; method: string }> {
  const fn = (Object.getPrototypeOf(controller) as Record<string, unknown>)[methodName] as NamedFunction;
  const text = fn.toString();
  const calls: Array<{ ctor: NamedFunction; method: string }> = [];
  for (const match of text.matchAll(/this\.(\w+)\.(\w+)\s*\(/g)) {
    const dependency = (controller as Record<string, unknown>)[match[1]];
    if (dependency && typeof dependency === "object") {
      calls.push({ ctor: dependency.constructor as NamedFunction, method: match[2] });
    }
  }
  return calls;
}

function roleHoldsPermission(role: RoleKey, permission: string): boolean {
  const seed = SYSTEM_ROLE_SEEDS.find((candidate) => candidate.key === role);
  if (!seed) throw new Error(`Missing system role seed: ${role}`);
  return seed.permissions.includes("*") || seed.permissions.includes(permission);
}

describe("staff RBAC two-gate conformance", () => {
  let moduleRef: TestingModule;
  const routes: RouteGate[] = [];

  beforeAll(async () => {
    indexSourceFiles(join(process.cwd(), "src"));
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const modules = moduleRef.get(ModulesContainer);

    for (const module of modules.values()) {
      for (const wrapper of module.controllers.values()) {
        const controller = wrapper.instance as object | null;
        if (!controller) continue;
        const controllerName = controller.constructor.name;
        for (const method of routeMethods(controller)) {
          const permissions = permissionsFor(controller, method);
          if (permissions.length === 0) continue;
          const calls = serviceCalls(controller, method);
          const gated = calls
            .map((call) => ({ ...call, roles: assertedRoles(call.ctor, call.method) }))
            .filter((call) => call.roles !== null);
          routes.push({
            route: `${controllerName}.${method}`,
            permissions,
            assertedRoles: gated[0]?.roles ?? null,
            serviceMethod: gated[0] ? `${gated[0].ctor.name}.${gated[0].method}` : null,
          });
        }
      }
    }
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it("I1: every enforced permission is held by at least one seeded staff role", () => {
    const orphaned = routes.flatMap((route) =>
      route.permissions
        .filter((permission) => !STAFF_ROLE_KEYS.some((role) => roleHoldsPermission(role, permission)))
        .map((permission) => `${route.route}: ${permission}`),
    );
    expect(orphaned, `orphaned permission enforcement:\n${orphaned.join("\n")}`).toEqual([]);
  });

  it("I2: every seeded-grant/service-role disagreement has one current, reasoned design exception", () => {
    const disagreements = routes.flatMap((route) => {
      if (!route.assertedRoles) return [];
      return route.permissions.flatMap((permission) =>
        STAFF_ROLE_KEYS
          .filter((role) => roleHoldsPermission(role, permission) && !route.assertedRoles!.includes(role))
          .map(
            (role) =>
              `${route.route} -> ${route.serviceMethod}: ${role} holds ${permission} but is rejected by [${route.assertedRoles!.join(", ")}]`,
          ),
      );
    });

    const documented = I2_DESIGN_EXCEPTIONS.flatMap((group) =>
      group.disagreements.map((disagreement) => ({ disagreement, group: group.name, reason: group.reason })),
    );
    const documentedSet = new Set(documented.map((entry) => entry.disagreement));
    const actualSet = new Set(disagreements);
    const duplicateExceptions = documented
      .filter((entry, index) => documented.findIndex((candidate) => candidate.disagreement === entry.disagreement) !== index)
      .map((entry) => `${entry.group}: ${entry.disagreement}`);
    const undocumented = disagreements.filter((disagreement) => !documentedSet.has(disagreement));
    const stale = documented
      .filter((entry) => !actualSet.has(entry.disagreement))
      .map((entry) => `${entry.group}: ${entry.disagreement}`);

    expect(duplicateExceptions, `I2 exceptions documented more than once:\n${duplicateExceptions.join("\n")}`).toEqual([]);
    expect(undocumented, `undocumented permission/role disagreements:\n${undocumented.join("\n")}`).toEqual([]);
    expect(stale, `stale I2 design exceptions:\n${stale.join("\n")}`).toEqual([]);
  });
});