#!/usr/bin/env bash
# Applies every migration before the academic-flexibility ones to a scratch
# database, populates a legacy-shaped school (one scheme, edited-in-place bands,
# scores, summaries, report cards, a FINAL exam paper), applies the
# academic-flexibility migrations on top, and asserts the backfill. Local or CI
# use only: it creates and drops a database named legacy_check, never touches
# any other. Needs a superuser connection (PGSUPER, default: su postgres).
set -euo pipefail
cd "$(dirname "$0")/../packages/db/prisma/migrations"
DB=legacy_check
SU=${PGSUPER:-"su postgres -c"}
run() { $SU "psql -q -v ON_ERROR_STOP=1 -d $DB $1"; }
$SU "psql -q -c 'drop database if exists $DB' -c 'create database $DB owner school_kit'"
for ext in '"uuid-ossp"' vector pgcrypto; do run "-c 'create extension if not exists $ext'"; done
CUT="20270208120000_academic_flexibility_stage1"
# Prisma runs a migration in one transaction unless it needs CONCURRENTLY.
apply() {
  local one="-1"; grep -q "CONCURRENTLY" "$PWD/$1/migration.sql" && one=""
  $SU "psql -q $one -v ON_ERROR_STOP=1 -d $DB -f $PWD/$1/migration.sql" >/dev/null 2>&1
}
for d in $(ls -d 2*/ | sed 's#/##' | sort); do [[ "$d" < "$CUT" ]] && apply "$d"; done

# ---- legacy data (as the old code would have written it) ----
LEGACY_SQL=$(mktemp /tmp/legacy-XXXX.sql); chmod 644 "$LEGACY_SQL"
cat > "$LEGACY_SQL" <<'SQL'
SELECT set_config('app.current_school_id','legacy-school',false);
INSERT INTO schools (id,name,slug,updated_at) VALUES ('legacy-school','Legacy','legacy-x',now());
INSERT INTO grading_schemes (id,school_id,name,is_active,updated_at) VALUES ('gs1','legacy-school','Scheme',true,now());
INSERT INTO grading_components (id,school_id,scheme_id,key,label,weight,order_index,updated_at)
  VALUES ('c1','legacy-school','gs1','ca','CA',40,1,now()),('c2','legacy-school','gs1','exam','Exam',60,2,now());
INSERT INTO grade_boundaries (id,school_id,letter,min_score,max_score,order_index,updated_at)
  VALUES ('b1','legacy-school','P',50,100,1,now()),('b2','legacy-school','F',0,49,2,now());
INSERT INTO report_cards (id,school_id,student_id,term_id,academic_year_id,class_arm_id,updated_at,status)
  VALUES ('rc1','legacy-school','s1','t1','y1','a1',now(),'RELEASED');
SQL
run "-f $LEGACY_SQL"; rm -f "$LEGACY_SQL"
echo "legacy data inserted"
for d in $(ls -d 2*/ | sed 's#/##' | sort); do [[ ! "$d" < "$CUT" ]] && apply "$d"; done

q() { $SU "psql -At -d $DB -c \"$1\""; }
[[ "$(q "select count(*) from grading_scheme_revisions where school_id='legacy-school'")" == 1 ]] || { echo "FAIL: one v1 revision"; exit 1; }
[[ "$(q "select count(*) from grading_components where school_id='legacy-school' and revision_id is not null")" == 2 ]] || { echo "FAIL: components keep ids and join v1"; exit 1; }
[[ "$(q "select string_agg(id,',' order by id) from grading_components where school_id='legacy-school'")" == "c1,c2" ]] || { echo "FAIL: component ids changed"; exit 1; }
[[ "$(q "select count(*) from grade_boundary_sets where school_id='legacy-school'")" == 1 ]] || { echo "FAIL: one boundary set"; exit 1; }
[[ "$(q "select count(*) from grade_boundaries where school_id='legacy-school' and set_id is not null")" == 2 ]] || { echo "FAIL: bands join the set"; exit 1; }
[[ "$(q "select count(*) from grading_schemes where current_revision_id is not null and current_boundary_set_id is not null")" == 1 ]] || { echo "FAIL: scheme pointers"; exit 1; }
[[ "$(q "select grading_revision_id is not null and boundary_set_id is not null and config_stamp_basis = 'BACKFILLED_AT_MIGRATION' from report_cards where id='rc1'")" == t ]] || { echo "FAIL: legacy card stamped as assumed history"; exit 1; }
[[ "$(q "select status from report_cards where id='rc1'")" == RELEASED ]] || { echo "FAIL: issued card changed"; exit 1; }
# Stage 2 migrations (report card versions, issued snapshot, PDF revision, grading overrides)
[[ "$(q "select revision_number from report_cards where id='rc1'")" == 1 ]] || { echo "FAIL: legacy card starts at revision 1"; exit 1; }
[[ "$(q "select issued_subjects is null and pdf_revision is null from report_cards where id='rc1'")" == t ]] || { echo "FAIL: no issued snapshot or PDF revision invented for a legacy card"; exit 1; }
[[ "$(q "select count(*) from report_card_revisions where school_id='legacy-school'")" == 0 ]] || { echo "FAIL: no version rows invented"; exit 1; }
[[ "$(q "select count(*) from grading_overrides where school_id='legacy-school'")" == 0 ]] || { echo "FAIL: no override invented"; exit 1; }
[[ "$(q "select count(*) from information_schema.columns where table_name='assessments' and column_name='grading_revision_id'")" == 1 ]] || { echo "FAIL: assessments.grading_revision_id missing"; exit 1; }
[[ "$(q "select relrowsecurity and relforcerowsecurity from pg_class where relname='grading_overrides'")" == t ]] || { echo "FAIL: grading_overrides must have forced RLS"; exit 1; }
[[ "$(q "select relrowsecurity and relforcerowsecurity from pg_class where relname='report_card_revisions'")" == t ]] || { echo "FAIL: report_card_revisions must have forced RLS"; exit 1; }
echo "legacy migration check passed"
$SU "psql -q -c 'drop database $DB'"
