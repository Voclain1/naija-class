"use client";

// #630: teachers no longer see any part of the health record (owner, admin
// and health officer only), so these render nothing. Kept as stubs with the
// same exports/props so teacher pages compile unchanged; drop the imports
// in a follow-up cleanup.
export function StudentHealthNote(_props: { studentId: string }) {
  return null;
}

export function ClassHealthNotes(_props: { armId: string }) {
  return null;
}
