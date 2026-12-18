-- Sprint 3: a Guidance Counsellor starting a parent conversation gets a
-- named-person OFFICE thread (recipient_user_id = counsellor) so only they
-- see it. The original constraint allowed recipient_user_id only for
-- CLASS_TEACHER, so officeStart failed with a check violation.
ALTER TABLE "message_threads" DROP CONSTRAINT "message_threads_class_teacher";
ALTER TABLE "message_threads" ADD CONSTRAINT "message_threads_class_teacher" CHECK (
  ("recipient" = 'CLASS_TEACHER' AND "recipient_user_id" IS NOT NULL)
  OR ("recipient" = 'OFFICE')
  OR ("recipient" NOT IN ('CLASS_TEACHER', 'OFFICE') AND "recipient_user_id" IS NULL)
);
