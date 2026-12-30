import {
  ConflictError,
  type BankTransferDestinationDto,
  type BankTransferUnavailableReason,
} from "@school-kit/types";

import type { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { completeDestination } from "./bank-transfer-destination.js";

export interface SchoolTransferRow {
  featureSwitches: unknown;
  directBankTransferEnabled: boolean;
  bankDetailsEnabled: boolean;
  bankName: string | null;
  bankAccountName: string | null;
  bankAccountNumber: string | null;
}

export const SCHOOL_TRANSFER_SELECT = {
  featureSwitches: true,
  directBankTransferEnabled: true,
  bankDetailsEnabled: true,
  bankName: true,
  bankAccountName: true,
  bankAccountNumber: true,
} as const;

export interface Availability {
  reason: BankTransferUnavailableReason | null;
  destination: BankTransferDestinationDto | null;
  platformFeatureEnabled: boolean;
}

/**
 * The ONE answer to "may parents use bank transfer at this school?". Read from
 * the school row inside the caller's transaction (never a cached value), so a
 * switch turned off stops the very next request.
 */
export function evaluateAvailability(features: FeatureSwitchesService, school: SchoolTransferRow): Availability {
  // Direct transfer is a core payment method, not a pilot: a school that
  // saves complete bank details and shows them to parents (either toggle)
  // offers it immediately, with no Paystack and no per-school rollout flip.
  // FEATURES_DISABLED remains the platform kill switch.
  const platformFeatureEnabled = !features.isPlatformDisabled("direct-bank-transfer");
  const destination = completeDestination(school);
  const optedIn = school.directBankTransferEnabled || school.bankDetailsEnabled;
  const reason: BankTransferUnavailableReason | null = !platformFeatureEnabled
    ? "FEATURE_OFF"
    : !optedIn
      ? "SCHOOL_NOT_OPTED_IN"
      : !destination
        ? "BANK_DETAILS_INCOMPLETE"
        : null;
  return { reason, destination, platformFeatureEnabled };
}

export function assertAvailable(a: Availability): BankTransferDestinationDto {
  if (a.reason || !a.destination) {
    throw new ConflictError("BANK_TRANSFER_UNAVAILABLE", "Bank transfer is not available for this school.", {
      reason: a.reason ?? "BANK_DETAILS_INCOMPLETE",
    });
  }
  return a.destination;
}
