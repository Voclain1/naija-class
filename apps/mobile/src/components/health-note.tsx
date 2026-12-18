// #630: teachers no longer see any part of the health record, so these
// render nothing. Stubs keep the same exports/props for callers.
export function StudentHealthNote(_props: { studentId: string; schoolId: string; userId: string }) {
  return null;
}

export function ClassHealthNotes(_props: { armId: string; schoolId: string; userId: string }) {
  return null;
}
