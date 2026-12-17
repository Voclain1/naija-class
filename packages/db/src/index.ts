export { PrismaClient, Prisma } from "./generated/prisma/client.js";
export type * from "./generated/prisma/client.js";
export {
  createPrismaClient,
  poolMaxFromEnv,
  databaseTimeoutsFromEnv,
  poolMetricsIntervalFromEnv,
  resolvePoolConfig,
  poolStats,
  reportPoolSaturation,
  DEFAULT_POOL_MAX,
  MAX_POOL_MAX,
  POOL_ACQUIRE_TIMEOUT_MS,
  POOL_IDLE_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  DEFAULT_POOL_METRICS_INTERVAL_MS,
  type CreatePrismaClientOptions,
  type DatabaseTimeouts,
  type ResolvedPoolConfig,
  type PoolStats,
} from "./prisma-client.js";
export { basePrisma, withTenant, isRetryableConnectionError } from "./tenant-client.js";
export { withGuardian } from "./with-guardian.js";
export {
  DEFAULT_CLASS_LEVELS,
  type DefaultClassLevel,
} from "./seeds/class-levels.js";
export { defaultArmFor, type DefaultArm, type DefaultArmSourceLevel } from "./seeds/class-arms.js";
export { DEFAULT_SUBJECTS, type DefaultSubject } from "./seeds/subjects.js";
export {
  SUBJECT_CATALOGUE,
  catalogueKeys,
  subjectMatchKey,
  type CatalogueStage,
  type CatalogueSubject,
} from "./seeds/subject-catalogue.js";
export {
  DEFAULT_GRADING_SCHEME_NAME,
  DEFAULT_GRADING_COMPONENTS,
  DEFAULT_GRADE_BOUNDARIES,
  type DefaultGradingComponent,
  type DefaultGradeBoundary,
} from "./seeds/grading.js";
export { SYSTEM_ROLE_SEEDS, type SystemRoleSeed } from "./seeds/system-roles.js";
// The shared new-school bootstrap. Read its header before adding a caller —
// it has a GUC precondition and a transaction-timeout requirement that are
// not visible from the call site.
export { applySchoolDefaults } from "./seeds/school-defaults.js";
export { createSchemeFixture, seedDefaultGradingScheme } from "./seeds/grading.js";