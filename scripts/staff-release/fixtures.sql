-- Fictional pre-Staff-Management and pre-academic-flexibility records.
INSERT INTO schools (id, name, slug, status, created_at, updated_at)
SELECT school, 'Qualification School ' || school, school, 'ACTIVE', now(), now()
FROM unnest(ARRAY['7cfe7e42-9497-460d-8c14-e469b1590001','7cfe7e42-9497-460d-8c14-e469b1590002']) school;

INSERT INTO users (id, school_id, email, first_name, last_name, is_active, created_at, updated_at)
SELECT school || '-' || job, school, job || '@' || school || '.example.test',
       'Fictional', job, job <> 'legacy', now(), now()
FROM unnest(ARRAY['7cfe7e42-9497-460d-8c14-e469b1590001','7cfe7e42-9497-460d-8c14-e469b1590002']) school
CROSS JOIN unnest(ARRAY['owner','admin','teacher','legacy','bursar']) job;

INSERT INTO roles (id, key, name, is_system, permissions)
SELECT 'qualification-' || role_key, role_key, role_key, true, '[]'
FROM unnest(ARRAY['owner','admin','teacher','bursar']) role_key;

INSERT INTO user_roles (user_id, role_id)
SELECT school || '-' || job, 'qualification-' || CASE WHEN job = 'legacy' THEN 'teacher' ELSE job END
FROM unnest(ARRAY['7cfe7e42-9497-460d-8c14-e469b1590001','7cfe7e42-9497-460d-8c14-e469b1590002']) school
CROSS JOIN unnest(ARRAY['owner','admin','teacher','legacy','bursar']) job;

INSERT INTO teacher_profiles (id, school_id, user_id, staff_number, updated_at)
SELECT school || '-profile-' || job, school, school || '-' || job, job, now()
FROM unnest(ARRAY['7cfe7e42-9497-460d-8c14-e469b1590001','7cfe7e42-9497-460d-8c14-e469b1590002']) school
CROSS JOIN unnest(ARRAY['teacher','legacy']) job;

INSERT INTO academic_years (id, school_id, label, start_date, end_date, is_current, updated_at)
SELECT id || '-year', id, '2025/2026', '2025-09-01', '2026-07-31', true, now() FROM schools;
INSERT INTO terms (id, school_id, academic_year_id, sequence, name, start_date, end_date, is_current, updated_at)
SELECT id || '-term', id, id || '-year', 1, 'First term', '2025-09-01', '2025-12-19', true, now() FROM schools;
INSERT INTO class_levels (id, school_id, name, code, stage, order_index, updated_at)
SELECT id || '-level', id, 'JSS 1', 'qa-jss1', 'JSS', 1, now() FROM schools;
INSERT INTO class_arms (id, school_id, class_level_id, name, code, class_teacher_id, updated_at)
SELECT id || '-arm', id, id || '-level', 'JSS 1 A', 'qa-jss1-a', id || '-legacy', now() FROM schools;
INSERT INTO subjects (id, school_id, name, code, updated_at)
SELECT id || '-subject', id, 'Mathematics', 'qa-maths', now() FROM schools;
INSERT INTO teacher_assignments (id, school_id, teacher_id, class_arm_id, subject_id, academic_year_id, term_id, updated_at)
SELECT id || '-assignment', id, id || '-legacy', id || '-arm', id || '-subject', id || '-year', id || '-term', now() FROM schools;

INSERT INTO students (id, school_id, admission_number, first_name, last_name, date_of_birth, gender, updated_at)
SELECT id || '-' || pupil, id, pupil, 'Fictional', pupil, '2013-01-12', 'FEMALE', now()
FROM schools CROSS JOIN unnest(ARRAY['released','draft']) pupil;
INSERT INTO enrollments (id, school_id, student_id, term_id, academic_year_id, class_arm_id, updated_at)
SELECT id || '-enrollment', school_id, id, school_id || '-term', school_id || '-year', school_id || '-arm', now() FROM students;
INSERT INTO grading_schemes (id, school_id, name, updated_at)
SELECT id || '-scheme', id, 'Qualification grading', now() FROM schools;
INSERT INTO grading_components (id, school_id, scheme_id, key, label, weight, order_index, updated_at)
SELECT id || '-exam', id, id || '-scheme', 'exam', 'Exam', 100, 1, now() FROM schools;
INSERT INTO assessment_scores (id, school_id, student_id, subject_id, term_id, component_id, score, entered_by, updated_at)
SELECT id || '-score', id, id || '-released', id || '-subject', id || '-term', id || '-exam', 72, id || '-legacy', now() FROM schools;
INSERT INTO assessments (id, school_id, student_id, subject_id, term_id, academic_year_id, class_arm_id, total_score, letter_grade, computed_at, updated_at)
SELECT id || '-result', id, id || '-released', id || '-subject', id || '-term', id || '-year', id || '-arm', 72, 'A', now(), now() FROM schools;
INSERT INTO report_cards (id, school_id, student_id, term_id, academic_year_id, class_arm_id, status, overall_total, overall_average, released_at, updated_at)
SELECT id || '-card-' || pupil, id, id || '-' || pupil, id || '-term', id || '-year', id || '-arm',
       CASE WHEN pupil = 'released' THEN 'RELEASED'::"ReportCardStatus" ELSE 'DRAFT'::"ReportCardStatus" END,
       72, 7200, CASE WHEN pupil = 'released' THEN now() END, now()
FROM schools CROSS JOIN unnest(ARRAY['released','draft']) pupil;

INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at)
SELECT id || '-session', id || '-owner', encode(digest(id || '-valid-token', 'sha256'), 'hex'), now(), now() + interval '1 day' FROM schools
UNION ALL
SELECT id || '-old-session', id || '-owner', encode(digest(id || '-expired-token', 'sha256'), 'hex'), now(), now() - interval '1 day' FROM schools;
