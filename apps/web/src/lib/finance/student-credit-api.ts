import type {
  AdjustStudentCreditInput,
  ApplyStudentCreditInput,
  ApplyStudentCreditResultDto,
  GrantStudentCreditInput,
  ManualStudentCreditInput,
  ReverseStudentCreditInput,
  StudentCreditBalanceDto,
  StudentCreditConfigDto,
  StudentCreditConfigInput,
  StudentCreditMutationDto,
  WrongAccountStudentCreditInput,
  WrongAccountStudentCreditResultDto,
} from "@school-kit/types";

import { apiFetch } from "../api-client";

// Student credit (docs/modules/student-credit.md §5). Every mutation
// carries a client-generated idempotency reference (see
// studentCreditReference) so a retry replays instead of double-moving.

export function getStudentCreditConfig(): Promise<StudentCreditConfigDto> {
  return apiFetch<StudentCreditConfigDto>("/student-credit/config", { method: "GET" });
}

export function setStudentCreditConfig(
  input: StudentCreditConfigInput,
): Promise<StudentCreditConfigDto> {
  return apiFetch<StudentCreditConfigDto>("/student-credit/config", {
    method: "PATCH",
    body: input,
  });
}

export function getStudentCredit(studentId: string): Promise<StudentCreditBalanceDto> {
  return apiFetch<StudentCreditBalanceDto>(
    `/student-credit/students/${encodeURIComponent(studentId)}`,
    { method: "GET" },
  );
}

export function grantStudentCredit(
  studentId: string,
  input: GrantStudentCreditInput,
): Promise<StudentCreditMutationDto> {
  return apiFetch<StudentCreditMutationDto>(
    `/student-credit/students/${encodeURIComponent(studentId)}/grant`,
    { method: "POST", body: input },
  );
}

export function applyStudentCredit(
  studentId: string,
  input: ApplyStudentCreditInput,
): Promise<ApplyStudentCreditResultDto> {
  return apiFetch<ApplyStudentCreditResultDto>(
    `/student-credit/students/${encodeURIComponent(studentId)}/apply`,
    { method: "POST", body: input },
  );
}

export function manualGrantStudentCredit(
  studentId: string,
  input: ManualStudentCreditInput,
): Promise<StudentCreditMutationDto> {
  return apiFetch<StudentCreditMutationDto>(
    `/student-credit/students/${encodeURIComponent(studentId)}/manual-grant`,
    { method: "POST", body: input },
  );
}

export function adjustStudentCredit(
  studentId: string,
  input: AdjustStudentCreditInput,
): Promise<StudentCreditMutationDto> {
  return apiFetch<StudentCreditMutationDto>(
    `/student-credit/students/${encodeURIComponent(studentId)}/adjust`,
    { method: "POST", body: input },
  );
}

export function refundOutStudentCredit(
  studentId: string,
  input: ManualStudentCreditInput,
): Promise<StudentCreditMutationDto> {
  return apiFetch<StudentCreditMutationDto>(
    `/student-credit/students/${encodeURIComponent(studentId)}/refund-out`,
    { method: "POST", body: input },
  );
}

export function reverseStudentCreditEntry(
  entryId: string,
  input: ReverseStudentCreditInput,
): Promise<StudentCreditMutationDto> {
  return apiFetch<StudentCreditMutationDto>(
    `/student-credit/entries/${encodeURIComponent(entryId)}/reverse`,
    { method: "POST", body: input },
  );
}

export function wrongAccountStudentCredit(
  input: WrongAccountStudentCreditInput,
): Promise<WrongAccountStudentCreditResultDto> {
  return apiFetch<WrongAccountStudentCreditResultDto>("/student-credit/wrong-account", {
    method: "POST",
    body: input,
  });
}
