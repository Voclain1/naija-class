/** Report endpoints can return exact counts. Keep the assistant's privacy boundary at render time. */
export function visibleInsightCount(count: number | string): string {
  return typeof count === "number" ? count >= 1 && count <= 4 ? "fewer than 5" : String(count) : "fewer than 5";
}

export function canShowCollectionAmounts(enrolled: number, debtors: number | string): boolean {
  return enrolled >= 5 && typeof debtors === "number" && (debtors === 0 || debtors >= 5);
}

export function visibleAcademicClasses<T extends { releasedCount: number }>(classes: readonly T[]): T[] {
  return classes.filter((group) => group.releasedCount >= 5);
}
