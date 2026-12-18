import type {
  FinanceVisibilitySettingsDto,
  SetFinanceVisibilityInput,
} from "@school-kit/types";

import { apiFetch } from "../api-client";

// Settings → Finance visibility (owner/admin only on the server).
export function getFinanceVisibility(): Promise<FinanceVisibilitySettingsDto> {
  return apiFetch<FinanceVisibilitySettingsDto>("/finance-visibility", { method: "GET" });
}

export function setFinanceVisibility(
  input: SetFinanceVisibilityInput,
): Promise<FinanceVisibilitySettingsDto> {
  return apiFetch<FinanceVisibilitySettingsDto>("/finance-visibility", {
    method: "PUT",
    body: input,
  });
}

export function clearFinanceVisibility(input: {
  subjectType: "ROLE" | "USER";
  roleKey?: string;
  userId?: string;
}): Promise<FinanceVisibilitySettingsDto> {
  const params = new URLSearchParams({ subjectType: input.subjectType });
  if (input.roleKey) params.set("roleKey", input.roleKey);
  if (input.userId) params.set("userId", input.userId);
  return apiFetch<FinanceVisibilitySettingsDto>(`/finance-visibility?${params.toString()}`, {
    method: "DELETE",
  });
}
