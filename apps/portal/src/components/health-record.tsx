"use client";

// #630: health records are excluded from the parent portal (owner, admin
// and health officer only), so this renders nothing. Stub kept with the
// same export/props so the student page compiles unchanged.
export function HealthRecord(props: { studentId: string }) {
  void props;
  return null;
}
