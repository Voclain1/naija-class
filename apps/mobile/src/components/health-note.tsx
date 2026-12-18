// #630: teachers no longer see any part of the health record, so these
// render nothing. Stubs keep the same exports/props for callers.
export function StudentHealthNote(props: { studentId: string; schoolId: string; userId: string }) {
  void props;
  return null;
}

export function ClassHealthNotes(props: { armId: string; schoolId: string; userId: string }) {
  void props;
  return null;
}
