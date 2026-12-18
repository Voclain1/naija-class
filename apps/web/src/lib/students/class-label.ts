// One clean class label (#634).
//
// Arm names in Nigerian schools usually already carry the level — the arm
// is "Primary 1A", not "A" — so joining level + arm produced
// "Primary 1 Primary 1A" in the students CSV and "Primary 1 · Primary 1A"
// on the roster. When the arm name already starts with the level name, the
// arm name alone is the label; otherwise level and arm are joined once.

export function classLabel(levelName: string, armName: string): string {
  const level = levelName.trim();
  const arm = armName.trim();
  if (!arm) return level;
  if (!level) return arm;
  if (arm.toLowerCase().startsWith(level.toLowerCase())) return arm;
  return `${level} ${arm}`;
}
