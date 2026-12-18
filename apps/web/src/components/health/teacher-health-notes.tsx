"use client";

// #630: teachers no longer see any part of the health record (owner, admin
// and health officer only), so these render nothing. Kept as stubs with the
// same exports/props so teacher pages compile unchanged; drop the imports
// in a follow-up cleanup.
export function StudentHealthNote(props: { studentId: string }) {
  void props;
  return null;
}

export function ClassHealthNotes(props: { armId: string }) {
  void props;
  return null;
}
