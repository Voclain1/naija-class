export function mayPersistQuery(queryKey: readonly unknown[], meta?: Readonly<Record<string, unknown>>): boolean {
  if (meta?.persist === false) return false;
  if (queryKey[0] === "staff") return false;
  // A student invitation lookup is keyed ["invitation", <raw token>]: the
  // word "token" never appears in that key, so the substring check below
  // did not catch it and the single-use invitation token was written to
  // plaintext AsyncStorage with the persisted cache (2026-12-19 audit).
  // Refuse the whole invitation subtree by name, whatever a caller keys it.
  if (queryKey[0] === "invitation") return false;
  // Student fees are not a student surface (2026-12-19 audit): no screen
  // fetches ["me", "fees"] any more, and a copy persisted by an older build
  // must not be rehydrated and kept alive by a newer one.
  if (queryKey[0] === "me" && queryKey[1] === "fees") return false;
  const key = JSON.stringify(queryKey).toLowerCase();
  return !key.includes("auth") && !key.includes("session") && !key.includes("token");
}
