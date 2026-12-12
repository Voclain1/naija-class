-- Fields that represent the existing records, excluding new version stamps.
SELECT id, school_id, is_active FROM users ORDER BY id;
SELECT user_id, role_id FROM user_roles ORDER BY user_id, role_id;
SELECT id, user_id, staff_number FROM teacher_profiles ORDER BY id;
SELECT id, class_teacher_id FROM class_arms ORDER BY id;
SELECT id, teacher_id, class_arm_id, subject_id, is_active FROM teacher_assignments ORDER BY id;
SELECT id, student_id, class_arm_id, status FROM enrollments ORDER BY id;
SELECT id, component_id, score, entered_by FROM assessment_scores ORDER BY id;
SELECT id, total_score, letter_grade FROM assessments ORDER BY id;
SELECT id, student_id, status, overall_total, overall_average, released_at FROM report_cards ORDER BY id;
SELECT id, user_id, token_hash, expires_at FROM sessions ORDER BY id;
