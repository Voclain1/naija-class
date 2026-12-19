"""Unit tests for release_tool.py. Run: python3 -m unittest infra/vps/release/test_release_tool.py -v
Every decision the release system makes about a manifest, a migration or a secret is a pure
function here, so it is tested with fixtures and no Docker, database or network."""
import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import release_tool as t  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
def jl(path):
    with open(path) as fh:
        return json.load(fh)


D = lambda c: "ghcr.io/voclain1/school-kit-api@sha256:" + c * 64  # noqa: E731


def mig(name, cls="additive", destructive=False, checksum=None):
    return {"name": name, "checksum": checksum or (name[-1].encode().hex() * 32)[:64], "class": cls, "destructive": destructive, "findings": []}


def manifest(sha="a" * 40, images="1", migrations=None, pg=18):
    migs = migrations if migrations is not None else [mig("20270101000000_a")]
    return {
        "schema": 1, "release_id": f"20261127T120000Z-{sha[:12]}", "git_sha": sha, "built_at": "2026-11-27T12:00:00Z", "pg_major": pg,
        "images": {s: f"ghcr.io/voclain1/school-kit-{s}@sha256:{images * 64}" for s in ("api", "render-worker", "web", "portal")},
        "migrate_image": "ghcr.io/voclain1/school-kit-migrate@sha256:" + "c" * 64,
        "migrations": migs, "schema_head": migs[-1]["name"] if migs else "", "migrations_digest": t.migrations_digest(migs),
    }


def applied(*migs, finished=True, rolled_back=False):
    return [{"name": m["name"], "checksum": m["checksum"], "finished": finished, "rolled_back": rolled_back} for m in migs]


class Classification(unittest.TestCase):
    def c(self, sql):
        return t.classify_sql(sql)

    def test_new_table_and_nullable_column_are_additive(self):
        self.assertEqual(self.c('CREATE TABLE "x" (id text primary key);\nALTER TABLE "y" ADD COLUMN "n" TEXT;')["class"], "additive")

    def test_constraints_on_a_table_created_in_the_same_migration_are_additive(self):
        r = self.c('CREATE TABLE "x" (id text, a text);\nALTER TABLE "x" ADD CONSTRAINT "u" UNIQUE (a);\nCREATE UNIQUE INDEX "i" ON "x"(a);\nINSERT INTO "x" VALUES (\'1\',\'2\');')
        self.assertEqual(r["class"], "additive", r)

    def test_unique_index_on_an_existing_table_is_breaking(self):
        self.assertEqual(self.c('CREATE UNIQUE INDEX "i" ON "payments"("ref");')["class"], "breaking")

    def test_constraint_on_a_column_added_in_the_same_migration_is_additive(self):
        r = self.c('ALTER TABLE "p" ADD COLUMN "k" TEXT;\nALTER TABLE "p" ADD CONSTRAINT "fk" FOREIGN KEY ("k") REFERENCES "q"("id");')
        self.assertEqual(r["class"], "additive", r)

    def test_check_constraint_on_an_existing_column_is_breaking(self):
        self.assertEqual(self.c('ALTER TABLE "p" ADD CONSTRAINT "c" CHECK (amount > 0);')["class"], "breaking")

    def test_destructive_statements(self):
        for sql in ("DROP TABLE x;", "ALTER TABLE x DROP COLUMN y;", "TRUNCATE x;", "TRUNCATE TABLE x;",
                    "TRUNCATE ONLY x;", "\n  TRUNCATE TABLE \"x\" CASCADE;", "DROP TYPE t;"):
            r = self.c(sql)
            self.assertEqual((r["class"], r["destructive"]), ("breaking", True), sql)

    def test_truncate_privilege_in_revoke_or_grant_is_not_destructive(self):
        for sql in ('REVOKE UPDATE, DELETE, TRUNCATE ON "presence_events" FROM PUBLIC, app_user;',
                    'GRANT SELECT, INSERT, TRUNCATE ON "presence_events" TO app_user;'):
            r = self.c(sql)
            self.assertEqual((r["class"], r["destructive"], r["findings"]), ("additive", False, []), sql)

    def test_delete_is_data_and_destructive(self):
        r = self.c("DELETE FROM x WHERE a = 1;")
        self.assertEqual((r["class"], r["destructive"]), ("data", True))

    def test_backfill_is_data_not_breaking(self):
        r = self.c("UPDATE payments SET legacy = '' WHERE legacy IS NULL;")
        self.assertEqual((r["class"], r["destructive"]), ("data", False))

    def test_not_null_without_default_is_breaking_but_with_default_is_not(self):
        self.assertEqual(self.c('ALTER TABLE p ADD COLUMN "z" TEXT NOT NULL;')["class"], "breaking")
        self.assertEqual(self.c("ALTER TABLE p ADD COLUMN \"z\" TEXT NOT NULL DEFAULT 'x';")["class"], "additive")

    def test_drop_function_is_breaking(self):
        self.assertEqual(self.c("DROP FUNCTION IF EXISTS f(text);")["class"], "breaking")

    def test_comments_and_function_bodies_are_not_statements(self):
        sql = "-- DROP TABLE nothing\n/* TRUNCATE x */\nCREATE FUNCTION f() RETURNS void AS $$ BEGIN DELETE FROM t; END $$ LANGUAGE plpgsql;"
        self.assertEqual(self.c(sql)["class"], "additive")

    def test_the_repositorys_real_migrations_classify_and_include_known_destructive_ones(self):
        folder = os.path.join(REPO, "packages", "db", "prisma", "migrations")
        migs = t.scan_migrations(folder)
        self.assertGreater(len(migs), 150)
        self.assertTrue(all(m["class"] in t.CLASSES for m in migs))
        self.assertTrue(any(m["destructive"] for m in migs))

    def test_checksum_is_prismas_sha256_of_the_file(self):
        with tempfile.NamedTemporaryFile("wb", delete=False) as f:
            f.write(b"SELECT 1;\n")
        self.addCleanup(os.unlink, f.name)
        import hashlib
        self.assertEqual(t.prisma_checksum(f.name), hashlib.sha256(b"SELECT 1;\n").hexdigest())


class ManifestValidation(unittest.TestCase):
    def test_valid(self):
        t.validate_manifest(manifest())

    def refuse(self, m, text):
        with self.assertRaises(t.Refusal) as cm:
            t.validate_manifest(m)
        self.assertIn(text, str(cm.exception))

    def test_tags_are_refused(self):
        m = manifest(); m["images"]["api"] = "ghcr.io/voclain1/school-kit-api:latest"
        self.refuse(m, "immutable")

    def test_foreign_registry_is_refused(self):
        m = manifest(); m["images"]["api"] = "evil.example/voclain1/school-kit-api@sha256:" + "d" * 64
        self.refuse(m, "allow-list")

    def test_prefix_lookalike_is_refused(self):
        m = manifest(); m["images"]["api"] = "ghcr.io/voclain1-evil/school-kit-api@sha256:" + "d" * 64
        self.refuse(m, "allow-list")

    def test_missing_required_service_and_unknown_key(self):
        m = manifest(); del m["images"]["portal"]; self.refuse(m, "images.portal")
        m = manifest(); m["extra"] = 1; self.refuse(m, "unexpected")
        m = manifest(); m["images"]["shell"] = D("e"); self.refuse(m, "unknown service")

    def test_bad_sha_id_and_digest_mismatch(self):
        m = manifest(); m["git_sha"] = "xyz"; self.refuse(m, "40-hex")
        m = manifest(); m["release_id"] = "20261127T120000Z-000000000000"; self.refuse(m, "release_id")
        m = manifest(); m["migrations_digest"] = "0" * 64; self.refuse(m, "migrations_digest")
        m = manifest(); m["schema_head"] = "nope"; self.refuse(m, "schema_head")

    def test_out_of_order_and_duplicate_migrations(self):
        m = manifest(migrations=[mig("20270201000000_b"), mig("20270101000000_a")]); self.refuse(m, "ascending")
        m = manifest(migrations=[mig("20270101000000_a"), mig("20270101000000_a")]); self.refuse(m, "duplicate")

    def test_optional_cbt_is_allowed(self):
        m = manifest(); m["images"]["cbt"] = D("f"); m["images"]["cbt"] = "ghcr.io/voclain1/school-kit-cbt@sha256:" + "f" * 64
        t.validate_manifest(m)


class Planning(unittest.TestCase):
    A = mig("20270101000000_a")
    B = mig("20270201000000_b", "additive")

    def plan(self, m, cur, rows):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "applied.tsv")
            with open(p, "w") as fh:
                for r in rows:
                    fh.write(f"{r['name']}\t{r['checksum']}\t{'t' if r['finished'] else 'f'}\t{'t' if r['rolled_back'] else 'f'}\n")
            return t.make_plan(m, cur, t.parse_applied(p))

    def test_noop(self):
        m = manifest()
        p = self.plan(m, m, applied(self.A))
        self.assertEqual((p["class"], p["services_changed"], p["blockers"]), ("NOOP", [], []))

    def test_app_only_lists_exactly_the_changed_services_in_apply_order(self):
        cur = manifest(images="1"); new = manifest(sha="b" * 40, images="2")
        new["images"]["web"] = cur["images"]["web"]
        p = self.plan(new, cur, applied(self.A))
        self.assertEqual(p["class"], "APP_ONLY")
        self.assertEqual(p["services_changed"], ["render-worker", "api", "portal"])
        self.assertFalse(p["needs_approval"] or p["needs_maintenance"])

    def test_additive_schema_needs_approval_but_not_maintenance(self):
        cur = manifest(); new = manifest(sha="b" * 40, images="2", migrations=[self.A, self.B])
        p = self.plan(new, cur, applied(self.A))
        self.assertEqual((p["class"], p["needs_approval"], p["needs_maintenance"], p["rollback_allowed_after"]), ("SCHEMA", True, False, True))
        self.assertEqual([x["name"] for x in p["pending"]], [self.B["name"]])

    def test_data_and_breaking_need_maintenance_and_breaking_forbids_rollback(self):
        cur = manifest()
        p = self.plan(manifest(sha="b" * 40, migrations=[self.A, mig("20270201000000_b", "data")]), cur, applied(self.A))
        self.assertTrue(p["needs_maintenance"]); self.assertTrue(p["rollback_allowed_after"])
        p = self.plan(manifest(sha="b" * 40, migrations=[self.A, mig("20270201000000_b", "breaking", True)]), cur, applied(self.A))
        self.assertTrue(p["needs_maintenance"]); self.assertFalse(p["rollback_allowed_after"]); self.assertTrue(p["destructive"])

    def test_modified_applied_migration_blocks(self):
        cur = manifest(); changed = dict(self.A, checksum="9" * 64)
        p = self.plan(manifest(sha="b" * 40, migrations=[changed]), cur, applied(self.A))
        self.assertTrue(any(b.startswith("CHECKSUM_MISMATCH") for b in p["blockers"]))

    def test_unresolved_failed_migration_blocks(self):
        cur = manifest()
        p = self.plan(manifest(sha="b" * 40, migrations=[self.A, self.B]), cur, applied(self.A) + applied(self.B, finished=False))
        self.assertTrue(any(b.startswith("UNRESOLVED_MIGRATION") for b in p["blockers"]))

    def test_a_failed_migration_is_unresolved_but_is_not_the_database_being_ahead(self):
        # after a failed migration and a rollback, the OLD release's manifest must not see "database ahead"
        cur = manifest()
        p = self.plan(manifest(), cur, applied(self.A) + applied(self.B, finished=False))
        self.assertEqual([b for b in p["blockers"] if b.startswith("DATABASE_AHEAD")], [])
        self.assertTrue(any(b.startswith("UNRESOLVED_MIGRATION") for b in p["blockers"]))

    def test_rolled_back_attempt_does_not_count_as_applied(self):
        cur = manifest()
        p = self.plan(manifest(sha="b" * 40, migrations=[self.A, self.B]), cur, applied(self.A) + applied(self.B, finished=False, rolled_back=True))
        self.assertEqual(p["blockers"], [])
        self.assertEqual([x["name"] for x in p["pending"]], [self.B["name"]])

    def test_out_of_order_migration_blocks(self):
        early = mig("20260101000000_early")
        cur = manifest(migrations=[self.A])
        p = self.plan(manifest(sha="b" * 40, migrations=[early, self.A]), cur, applied(self.A))
        self.assertTrue(any(b.startswith("OUT_OF_ORDER") for b in p["blockers"]))

    def test_database_ahead_of_an_older_release_is_a_rollback_like_when_safe_and_blocked_when_breaking(self):
        cur = manifest(sha="b" * 40, migrations=[self.A, self.B])
        old = manifest(migrations=[self.A])
        p = self.plan(old, cur, applied(self.A, self.B))
        self.assertEqual((p["kind"], p["blockers"], p["needs_approval"]), ("ROLLBACK_LIKE", [], True))
        cur2 = manifest(sha="b" * 40, migrations=[self.A, mig("20270201000000_b", "breaking")])
        p = self.plan(old, cur2, applied(self.A, mig("20270201000000_b", "breaking")))
        self.assertTrue(any(b.startswith("DATABASE_AHEAD") for b in p["blockers"]))

    def test_no_baseline_blocks(self):
        p = self.plan(manifest(), None, applied(self.A))
        self.assertIn("NO_BASELINE", p["blockers"])

    def test_bad_applied_rows_are_refused_not_guessed(self):
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("only\ttwo\n")
        self.addCleanup(os.unlink, f.name)
        with self.assertRaises(t.Refusal):
            t.parse_applied(f.name)


class RollbackCheck(unittest.TestCase):
    A = mig("20270101000000_a"); ADD = mig("20270201000000_b", "additive"); BRK = mig("20270301000000_c", "breaking", True)

    def check(self, cur_migs, target_migs, rows):
        return t.rollback_check(manifest(sha="b" * 40, migrations=cur_migs), manifest(migrations=target_migs), applied(*rows))

    def test_nothing_extra_is_allowed(self):
        self.assertTrue(self.check([self.A], [self.A], [self.A])["allowed"])

    def test_additive_extra_is_allowed(self):
        r = self.check([self.A, self.ADD], [self.A], [self.A, self.ADD])
        self.assertTrue(r["allowed"]); self.assertEqual(r["extras"], [self.ADD["name"]])

    def test_breaking_extra_forbids_rollback(self):
        r = self.check([self.A, self.BRK], [self.A], [self.A, self.BRK])
        self.assertFalse(r["allowed"]); self.assertIn("breaking", r["reasons"][0])

    def test_unknown_extra_forbids_rollback(self):
        r = self.check([self.A], [self.A], [self.A, self.ADD])
        self.assertFalse(r["allowed"])

    def test_a_failed_attempt_is_not_an_extra(self):
        cur = manifest(sha="b" * 40, migrations=[self.A, self.BRK])
        rows = applied(self.A) + applied(self.BRK, finished=False)
        self.assertTrue(t.rollback_check(cur, manifest(migrations=[self.A]), rows)["allowed"])


class Redaction(unittest.TestCase):
    def test_masks_secrets_and_personal_data(self):
        samples = {
            "postgresql://app_user:Sup3rS3cret@db:5432/x": "Sup3rS3cret",
            "redis://:p@ss@h": None,
            "key sk_live_abcdefgh12345678": "abcdefgh12345678",
            "pk_test_abcdefgh12345678": "abcdefgh12345678",
            "whsec_ABCDEFGH12345678": "ABCDEFGH12345678",
            "re_ABCDEFGHIJKL1234": "ABCDEFGHIJKL1234",
            "ghp_ABCDEFGHIJKLMNOPQRSTUVWX": "ABCDEFGHIJKLMNOPQRSTUVWX",
            "Authorization: Bearer abcdefghijklmnop12345": "abcdefghijklmnop12345",
            "x-paystack-signature: 0123456789abcdef": "0123456789abcdef",
            "RESEND_API_KEY=re_abcdef0123456789": "re_abcdef0123456789",
            "BETTER_AUTH_SECRET=hunter2hunter2": "hunter2hunter2",
            "contact parent@example.com now": "parent@example.com",
            "call 08031234567": "08031234567",
            "call +2348031234567": "2348031234567",
            "token eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abcdefghijkl": "eyJzdWIiOiIxMjM0",
        }
        for text, secret in samples.items():
            out = t.redact(text)
            if secret:
                self.assertNotIn(secret, out, text)

    def test_does_not_destroy_ordinary_text(self):
        s = "api is healthy on release 20261127T120000Z-aabbccddeeff (3 services)"
        self.assertEqual(t.redact(s), s)

    def test_event_values_are_redacted_on_write(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "h.jsonl")
            t.append_event(p, "x", t.kv_pairs(["note=postgresql://u:pw123456@h/db", "n=3", "ok=true"]))
            line = jl(p)
            self.assertNotIn("pw123456", json.dumps(line))
            self.assertEqual((line["n"], line["ok"]), (3, True))


class CaddyMaintenance(unittest.TestCase):
    def test_a_truncated_or_altered_candidate_is_caught_even_when_it_is_a_valid_caddyfile(self):
        text = open(os.path.join(REPO, "infra", "vps", "Caddyfile")).read()
        good = t.maintenance_caddyfile(text, "# M")
        t.verify_maintenance_caddyfile(text, good, "# M")
        for bad in (good[:40], good[: len(good) // 2], good.replace("503", "200"), text, ""):
            with self.assertRaises(t.Refusal):
                t.verify_maintenance_caddyfile(text, bad, "# M")

    def test_site_candidate_verification(self):
        site = '*.{$D} {\n\ttls {\n\t\tdns cloudflare {env.T}\n\t}\n\thandle {\n\t\treverse_proxy p:3000\n\t}\n}\n'
        good = t.maintenance_site(site)
        t.verify_maintenance_site(site, good)
        with self.assertRaises(t.Refusal):
            t.verify_maintenance_site(site, good[:20])

    def test_only_the_three_school_kit_blocks_change(self):
        text = open(os.path.join(REPO, "infra", "vps", "Caddyfile")).read()
        out = t.maintenance_caddyfile(text, "# M")
        self.assertEqual(out.count("# M\n"), 3)
        self.assertEqual(out.count("respond"), 3)
        self.assertIn("import sites/*.caddy", out)
        self.assertIn("(upstream) {", out)
        self.assertIn("trusted_proxies", out)

    def test_refuses_when_a_block_is_missing(self):
        with self.assertRaises(t.Refusal):
            t.maintenance_caddyfile("{$API_HOST} {\n\trespond ok\n}\n", "# M")

    def test_site_keeps_its_tls_block_and_drops_handlers(self):
        site = '*.{$SCHOOL_ADDRESS_DOMAIN} {\n\ttls {\n\t\tdns cloudflare {env.CLOUDFLARE_API_TOKEN}\n\t}\n\thandle {\n\t\treverse_proxy portal:3000\n\t}\n}\n'
        out = t.maintenance_site(site)
        self.assertIn("dns cloudflare {env.CLOUDFLARE_API_TOKEN}", out)
        self.assertNotIn("reverse_proxy", out)
        self.assertIn("503", out)


def route(host, upstream, group=None):
    r = {"match": [{"host": [host]}], "handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": upstream}]}]}
    if group:
        r["group"] = group
    return r


class CaddyEquivalence(unittest.TestCase):
    def cfg(self, *routes):
        return {"apps": {"http": {"servers": {"srv0": {"routes": list(routes)}}}}, "admin": {"x": 1}}

    def test_a_pure_renumbering_of_group_ids_is_equivalent(self):
        a = self.cfg(route("a.test", "x:1", "group0"), route("b.test", "y:2", "group1"), route("b.test", "z:3", "group1"))
        b = self.cfg(route("a.test", "x:1", "group4"), route("b.test", "y:2", "group7"), route("b.test", "z:3", "group7"))
        self.assertEqual(t.caddy_servers(a), t.caddy_servers(b))

    def test_a_real_change_is_not_hidden_by_the_normalisation(self):
        base = self.cfg(route("a.test", "x:1", "group0"))
        for changed in (self.cfg(route("a.test", "OTHER:1", "group0")), self.cfg(route("c.test", "x:1", "group0")), self.cfg()):
            self.assertNotEqual(t.caddy_servers(base), t.caddy_servers(changed))

    def test_group_structure_is_still_compared(self):
        shared = self.cfg(route("a.test", "x:1", "group0"), route("b.test", "y:2", "group0"))
        apart = self.cfg(route("a.test", "x:1", "group0"), route("b.test", "y:2", "group1"))
        self.assertNotEqual(t.caddy_servers(shared), t.caddy_servers(apart))

    def test_one_site_is_compared_alone_so_other_sites_cannot_renumber_it(self):
        before = self.cfg(route("sk.test", "api:1", "group0"), route("bg.test", "bg:9", "group1"))
        during = self.cfg(route("bg.test", "bg:9", "group0"))          # sk.test's group is gone: bg.test is now group0
        self.assertNotEqual(t.caddy_servers(before), t.caddy_servers(during))
        self.assertEqual(t.caddy_site_routes(before, "bg.test"), t.caddy_site_routes(during, "bg.test"))
        changed = self.cfg(route("bg.test", "EVIL:9", "group0"))
        self.assertNotEqual(t.caddy_site_routes(before, "bg.test"), t.caddy_site_routes(changed, "bg.test"))

    def test_cli(self):
        with tempfile.TemporaryDirectory() as d:
            pa, pb = os.path.join(d, "a.json"), os.path.join(d, "b.json")
            json.dump(self.cfg(route("a.test", "x:1", "group0")), open(pa, "w"))
            json.dump(self.cfg(route("a.test", "x:1", "group9")), open(pb, "w"))
            self.assertEqual(t.main(["caddy-equivalent", pa, pb]), 0)
            self.assertEqual(t.main(["caddy-equivalent", pa, pb, "--host", "a.test"]), 0)
            self.assertEqual(t.main(["caddy-equivalent", pa, pb, "--host", "absent.test"]), 3)   # a site that is not there is never "equivalent"


class JournalAndState(unittest.TestCase):
    def test_state_cli_both_file_argument_orders(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "state.json")
            cli = [sys.executable, os.path.join(HERE, "release_tool.py"), "state"]
            subprocess.run(cli + ["set", "--file", path, "verified_scope=internal+edge",
                                  "verified_checks=images,health"], check=True)
            subprocess.run(cli + ["--file", path, "set", "phase=COMPLETE"], check=True)
            self.assertEqual(jl(path)["verified_scope"], "internal+edge")
            self.assertEqual(jl(path)["verified_checks"], "images,health")
            self.assertEqual(jl(path)["phase"], "COMPLETE")
            result = subprocess.run(cli + ["set", "--file", path, "--unknown"],
                                    capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(jl(path)["phase"], "COMPLETE")

    def test_state_is_atomic_and_merges(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "state.json")
            self.assertEqual(t.main(["state", "set", "--file", p, "phase=STAGED", "mutated=false"]), 0)
            self.assertEqual(t.main(["state", "set", "--file", p, "phase=SWITCHED"]), 0)
            s = jl(p)
            self.assertEqual((s["phase"], s["mutated"]), ("SWITCHED", False))
            self.assertEqual(oct(os.stat(p).st_mode & 0o777), "0o600")
            self.assertEqual([x for x in os.listdir(d) if x.startswith(".tmp")], [])

    def test_bad_key_is_refused(self):
        self.assertEqual(t.main(["state", "set", "--file", "/nonexistent/x", "Bad Key=1"]), 2)

    def test_cli_build_manifest_end_to_end(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "migrations", "20270101000000_a"))
            open(os.path.join(d, "migrations", "20270101000000_a", "migration.sql"), "w").write("CREATE TABLE t (id int);")
            out = os.path.join(d, "m.json")
            args = ["build-manifest", "--git-sha", "a" * 40, "--pg-major", "18", "--migrations-dir", os.path.join(d, "migrations"),
                    "--migrate-image", "ghcr.io/voclain1/school-kit-migrate@sha256:" + "c" * 64, "--out", out, "--built-at", "2026-11-27T12:00:00Z"]
            for s in ("api", "render-worker", "web", "portal"):
                args += ["--image", f"{s}=ghcr.io/voclain1/school-kit-{s}@sha256:{'d' * 64}"]
            self.assertEqual(t.main(args), 0)
            self.assertEqual(t.main(["validate", out]), 0)
            m = jl(out)
            self.assertEqual(m["release_id"], "20261127T120000Z-" + "a" * 12)
            self.assertEqual(m["migrations"][0]["class"], "additive")
            # a tampered manifest is refused
            m["migrations"][0]["checksum"] = "0" * 64
            with open(out, "w") as fh:
                json.dump(m, fh)
            self.assertEqual(t.main(["validate", out]), 2)


class ScopedBuilds(unittest.TestCase):
    """Unchanged units keep their digest (no restart); changed ones are built; the commit label
    follows the unit, not the release."""
    U = {"api": "aaaa1111aaaa", "render-worker": "bbbb2222bbbb", "web": "cccc3333cccc--", "portal": "dddd4444dddd--", "migrate": "eeee5555eeee"}

    def prev(self):
        m = manifest(sha="a" * 40)
        m["inputs"] = dict(self.U)
        m["provenance"] = {u: "a" * 40 for u in list(self.U)}
        return m

    def test_need_build_lists_only_changed_units(self):
        self.assertEqual(t.need_build(self.prev(), dict(self.U)), [])
        self.assertEqual(t.need_build(self.prev(), dict(self.U, web="ffff0000ffff--")), ["web"])
        self.assertEqual(t.need_build(self.prev(), dict(self.U, api="abababababab", migrate="cdcdcdcdcdcd")), ["api", "migrate"])

    def test_no_previous_release_builds_everything_but_the_optional_exam_app(self):
        inputs = dict(self.U, cbt="a1b2c3d4e5f6--")
        self.assertEqual(t.need_build(None, inputs), ["api", "render-worker", "web", "portal", "migrate"])
        self.assertIn("cbt", t.need_build(None, inputs, with_cbt=True))

    def test_the_exam_app_follows_the_previous_release(self):
        prev = self.prev(); prev["images"]["cbt"] = "ghcr.io/voclain1/school-kit-cbt@sha256:" + "f" * 64; prev["inputs"]["cbt"] = "a1b2c3d4e5f6--"
        self.assertEqual(t.need_build(prev, dict(self.U, cbt="0f0f0f0f0f0f--")), ["cbt"])

    def test_missing_inputs_hash_is_refused_not_guessed(self):
        with self.assertRaises(t.Refusal):
            t.need_build(self.prev(), {"api": "aaaa1111aaaa"})

    def run_build(self, d, built, inputs, previous):
        os.makedirs(os.path.join(d, "mig", "20270101000000_a"), exist_ok=True)
        with open(os.path.join(d, "mig", "20270101000000_a", "migration.sql"), "w") as fh:
            fh.write("CREATE TABLE t (id int);")
        pj = os.path.join(d, "prev.json")
        with open(pj, "w") as fh:
            json.dump(previous, fh)
        out = os.path.join(d, "m.json")
        args = ["build-manifest", "--git-sha", "b" * 40, "--pg-major", "18", "--migrations-dir", os.path.join(d, "mig"), "--out", out,
                "--built-at", "2026-11-28T12:00:00Z", "--previous", pj]
        for u, ref in built.items():
            args += ["--built", f"{u}=ghcr.io/voclain1/school-kit-{u}@sha256:{ref * 64}"]
        for u, h in inputs.items():
            args += ["--input", f"{u}={h}"]
        return t.main(args), out

    def test_manifest_reuses_unchanged_units_with_their_original_commit(self):
        with tempfile.TemporaryDirectory() as d:
            rc, out = self.run_build(d, {"web": "9"}, dict(self.U, web="1234abcd1234--"), self.prev())
            self.assertEqual(rc, 0)
            m = jl(out)
            self.assertEqual(m["images"]["api"], self.prev()["images"]["api"])        # same digest, not restarted
            self.assertEqual(m["images"]["web"], "ghcr.io/voclain1/school-kit-web@sha256:" + "9" * 64)
            self.assertEqual((m["provenance"]["api"], m["provenance"]["web"]), ("a" * 40, "b" * 40))
            self.assertEqual(m["inputs"]["web"], "1234abcd1234--")
            plan = t.make_plan(m, self.prev(), applied(*m["migrations"]))
            self.assertEqual(plan["services_changed"], ["web"])

    def test_a_changed_unit_that_was_not_built_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            rc, _ = self.run_build(d, {}, dict(self.U, web="deadbeefdead--"), self.prev())
            self.assertEqual(rc, 2)

    def test_a_lookalike_unit_name_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(self.run_build(d, {"postgres": "9"}, dict(self.U), self.prev())[0], 2)


class CaddyRecoveryIntent(unittest.TestCase):
    """Finding 3: an interrupted write is told apart from an unrelated edit, and only the former is ever repaired."""
    ORIG = "{$API_HOST} {\n\treverse_proxy api:4000\n}\n" * 3
    MAINT = "# RELEASE-MAINTENANCE\n{$API_HOST} {\n\theader Retry-After \"120\"\n\trespond \"Maintenance\" 503\n}\n" * 3

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.d = os.path.join(self.tmp.name, "dep"); os.makedirs(os.path.join(self.d, "sites.pre-release"))
        self.cf = os.path.join(self.tmp.name, "Caddyfile")
        self.site = os.path.join(self.tmp.name, "school.caddy")
        for path, text in ((os.path.join(self.d, "Caddyfile.pre-release"), self.ORIG), (os.path.join(self.d, "Caddyfile.maintenance"), self.MAINT),
                           (os.path.join(self.d, "sites.pre-release", "school-addresses.caddy"), "*.s.test {\n\trespond ok\n}\n"),
                           (os.path.join(self.d, "school-addresses.maintenance"), "*.s.test {\n\trespond 503\n}\n"),
                           (self.cf, self.ORIG), (self.site, "*.s.test {\n\trespond ok\n}\n")):
            with open(path, "w") as fh:
                fh.write(text)
        t.caddy_record_save(self.d, t.caddy_record_build(self.d, self.cf, self.site))

    def tearDown(self):
        self.tmp.cleanup()

    def write_in_place(self, text):
        with open(self.cf, "r+") as fh:        # same inode, as `cat > Caddyfile` does
            fh.seek(0); fh.truncate(); fh.write(text)

    def verdict(self, **kw):
        return t.caddy_classify(self.d, **kw)[0]

    def test_no_record_means_no_window(self):
        os.unlink(os.path.join(self.d, t.CADDY_RECORD))
        self.assertEqual(self.verdict(), "NO_RECORD")

    def test_both_recorded_versions_are_consistent(self):
        self.assertEqual(self.verdict(), "CONSISTENT")
        self.write_in_place(self.MAINT)
        self.assertEqual(self.verdict(), "CONSISTENT")

    def test_a_prefix_of_the_intended_content_with_a_pending_intent_is_an_interrupted_write(self):
        t.caddy_record_intent(self.d, "to_maintenance", "pending")
        self.write_in_place(self.MAINT[:40])
        v, direction, _ = t.caddy_classify(self.d)
        self.assertEqual((v, direction), ("INTERRUPTED", "to_maintenance"))
        self.write_in_place("")                    # truncated and nothing written yet
        self.assertEqual(self.verdict(), "INTERRUPTED")

    def test_an_interrupted_restore_is_recognised_in_its_own_direction(self):
        self.write_in_place(self.MAINT)
        t.caddy_record_intent(self.d, "to_original", "pending")
        self.write_in_place(self.ORIG[:25])
        self.assertEqual(t.caddy_classify(self.d)[:2], ("INTERRUPTED", "to_original"))

    def test_a_partial_file_with_NO_write_in_progress_is_not_repaired(self):
        self.write_in_place(self.MAINT[:40])      # intent is "none"
        self.assertEqual(self.verdict(), "UNRELATED_EDIT")
        t.caddy_record_intent(self.d, "to_maintenance", "done")
        self.assertEqual(self.verdict(), "UNRELATED_EDIT")

    def test_an_edit_that_is_not_a_prefix_is_unrelated_even_while_a_write_is_pending(self):
        t.caddy_record_intent(self.d, "to_maintenance", "pending")
        self.write_in_place(self.ORIG + "{$OTHER_HOST} {\n\trespond hi\n}\n")   # somebody's addition
        v, _, why = t.caddy_classify(self.d)
        self.assertEqual(v, "UNRELATED_EDIT"); self.assertIn("prefix", why)

    def test_a_file_replaced_by_an_editor_is_a_different_inode_and_never_repaired(self):
        t.caddy_record_intent(self.d, "to_maintenance", "pending")
        new = self.cf + ".new"
        with open(new, "w") as fh:
            fh.write(self.MAINT[:40])              # looks like a prefix, but it is a different file
        os.replace(new, self.cf)
        v, _, why = t.caddy_classify(self.d)
        self.assertEqual(v, "UNRELATED_EDIT"); self.assertIn("inode", why)

    def test_a_container_seeing_another_file_is_a_bind_mount_identity_failure(self):
        t.caddy_record_intent(self.d, "to_maintenance", "pending")
        self.write_in_place(self.MAINT[:40])
        ino = str(os.stat(self.cf).st_ino)
        self.assertEqual(self.verdict(container_ino=ino), "INTERRUPTED")
        v, _, why = t.caddy_classify(self.d, container_ino="99999999")
        self.assertEqual(v, "UNRELATED_EDIT"); self.assertIn("bind-mount", why)

    def test_a_tampered_saved_copy_invalidates_the_record(self):
        t.caddy_record_intent(self.d, "to_maintenance", "pending")
        self.write_in_place(self.MAINT[:40])
        with open(os.path.join(self.d, "Caddyfile.maintenance"), "a") as fh:
            fh.write("# edited\n")
        self.assertEqual(self.verdict(), "RECORD_INVALID")

    def test_the_school_address_site_is_judged_the_same_way(self):
        t.caddy_record_intent(self.d, "to_maintenance", "pending")
        with open(self.site, "r+") as fh:
            fh.seek(0); fh.truncate(); fh.write("*.s.test {\n\trespon")
        self.assertEqual(self.verdict(), "INTERRUPTED")
        with open(self.site, "r+") as fh:
            fh.seek(0); fh.truncate(); fh.write("something else entirely\n")
        self.assertEqual(self.verdict(), "UNRELATED_EDIT")

    def test_a_missing_live_file_is_not_repaired_by_guesswork(self):
        os.unlink(self.cf)
        self.assertEqual(self.verdict(), "UNRELATED_EDIT")

    def test_cli_exit_codes(self):
        t.caddy_record_intent(self.d, "to_maintenance", "pending")
        self.write_in_place(self.MAINT[:40])
        self.assertEqual(t.main(["caddy-classify", "--dir", self.d]), 10)
        self.write_in_place("x")
        self.assertEqual(t.main(["caddy-classify", "--dir", self.d]), 11)


class AcceptanceRecord(unittest.TestCase):
    """Finding 4 and review 3: COMPLETE needs a durable record that names THIS release id and manifest checksum, says what was
    really checked, and a retained manifest that exists and matches."""
    RID = "20261127T120000Z-aaaaaaaaaaaa"
    MANIFEST = b'{"release_id": "x"}\n'

    def setUp(self):
        import hashlib
        self.SHA = hashlib.sha256(self.MANIFEST).hexdigest()
        self.tmp = tempfile.TemporaryDirectory(); self.d = self.tmp.name
        os.makedirs(os.path.join(self.d, "acceptance")); os.makedirs(os.path.join(self.d, "releases", self.RID))
        with open(os.path.join(self.d, "releases", self.RID, "manifest.json"), "wb") as fh:
            fh.write(self.MANIFEST)
        self.write_state(); self.write_record()

    def tearDown(self):
        self.tmp.cleanup()

    def write_state(self, **over):
        st = {"release_id": self.RID, "manifest_sha256": self.SHA, "accepted": True, "phase": "COMPLETE"}; st.update(over)
        with open(os.path.join(self.d, "state.json"), "w") as fh:
            json.dump(st, fh)

    def write_record(self, **over):
        rec = {"release_id": self.RID, "manifest_sha256": self.SHA, "accepted_at": "2026-11-27T12:00:00Z", "scope": "internal+edge",
               "checks": ["images", "migrations", "edge-routing"]}; rec.update(over)
        with open(os.path.join(self.d, "acceptance", f"{self.RID}.json"), "w") as fh:
            json.dump(rec, fh)

    def test_a_matching_record_is_valid(self):
        self.assertTrue(t.acceptance_check(self.d)[0])

    def test_accepted_true_alone_is_not_enough(self):
        os.unlink(os.path.join(self.d, "acceptance", f"{self.RID}.json"))
        ok, why = t.acceptance_check(self.d)
        self.assertFalse(ok); self.assertIn("missing", why)

    def test_a_record_for_another_release_id_is_refused(self):
        self.write_record(release_id="20261127T130000Z-bbbbbbbbbbbb")
        self.assertFalse(t.acceptance_check(self.d)[0])

    def test_a_record_for_another_manifest_checksum_is_refused(self):
        self.write_record(manifest_sha256="b" * 64)
        self.assertFalse(t.acceptance_check(self.d)[0])

    def test_a_manifest_changed_after_acceptance_is_refused(self):
        with open(os.path.join(self.d, "releases", self.RID, "manifest.json"), "w") as fh:
            fh.write("{}")
        ok, why = t.acceptance_check(self.d)
        self.assertFalse(ok); self.assertIn("manifest kept", why)

    def test_a_missing_retained_manifest_is_refused(self):
        os.unlink(os.path.join(self.d, "releases", self.RID, "manifest.json"))
        ok, why = t.acceptance_check(self.d)
        self.assertFalse(ok); self.assertIn("missing", why)

    def test_a_record_that_covers_less_than_internal_and_edge_is_refused(self):
        for scope in ("internal", "edge", "none", None):
            self.write_record(scope=scope)
            ok, why = t.acceptance_check(self.d)
            self.assertFalse(ok, scope); self.assertIn("not internal+edge", why)

    def test_a_record_that_lists_no_checks_is_refused(self):
        self.write_record(checks=[])
        ok, why = t.acceptance_check(self.d)
        self.assertFalse(ok); self.assertIn("no checks", why)

    def test_state_that_does_not_say_accepted_is_refused(self):
        self.write_state(accepted=False)
        self.assertFalse(t.acceptance_check(self.d)[0])

    def test_a_malformed_record_is_refused_not_trusted(self):
        with open(os.path.join(self.d, "acceptance", f"{self.RID}.json"), "w") as fh:
            fh.write("{not json")
        self.assertFalse(t.acceptance_check(self.d)[0])

    def test_a_path_like_release_id_cannot_reach_another_file(self):
        self.write_state(release_id="../state")
        self.assertFalse(t.acceptance_check(self.d)[0])


def container(name, service="", project="skq", aliases=(), ips=(), ports=(), hostnet=False):
    labels = {"com.docker.compose.project": project, "com.docker.compose.service": service} if service else {}
    return {"Name": "/" + name, "Config": {"Labels": labels, "Hostname": name[:12]},
            "NetworkSettings": {"Networks": {"skq_default": {"Aliases": list(aliases), "IPAddress": (ips or ("",))[0]}},
                                "Ports": {f"{p}/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(p)}] for p in ports}},
            "HostConfig": {"NetworkMode": "host" if hostnet else "default"}}


FLEET = [
    container("skq-api-1", "api", aliases=["api", "api-alias"], ips=["172.20.0.5"], ports=[4000]),
    container("skq-portal-1", "portal", aliases=["portal", "custom-portal"], ips=["172.20.0.6"], ports=[3002]),
    container("skq-web-1", "web", aliases=["web"], ips=["172.20.0.7"], ports=[3001]),
    container("skq-render-worker-1", "render-worker", aliases=["render-worker"], ips=["172.20.0.8"]),
    container("skq-redis-1", "redis", aliases=["redis"], ips=["172.20.0.9"]),
    container("skq-cbt-1", "cbt", aliases=["cbt"], ips=["172.20.0.11"], ports=[3003]),
    container("skq-landing-1", "landing", aliases=["landing"], ips=["172.20.0.10"], ports=[3004]),
    container("betgenius-app", "app", project="betgenius", aliases=["bg-app"], ips=["172.21.0.2"], ports=[9100]),
]


class RouteAccounting(unittest.TestCase):
    """Finding 6 and review 1: every route is accounted for before maintenance. Upstreams are RESOLVED (names, services,
    aliases, addresses, published ports); unknown and dynamic ones fail closed; a decision never covers a writer."""
    def cfg(self, *routes):
        return {"apps": {"http": {"servers": {"srv0": {"routes": list(routes)}}}}}

    @staticmethod
    def route(host, dial=None, dynamic=False):
        h = {"handler": "reverse_proxy"}
        if dial:
            h["upstreams"] = [{"dial": dial}]
        if dynamic:
            h["dynamic_upstreams"] = {"source": "a", "name": "api", "port": "4000"}
        if not dial and not dynamic:
            h = {"handler": "static_response", "body": "x"}
        return {"match": [{"host": [host]}] if host else [], "handle": [{"handler": "subroute", "routes": [{"handle": [h]}]}]}

    MANAGED = {"api.sk.test", "app.sk.test", "portal.sk.test", "*.schools.sk.test"}
    INV = t.docker_inventory(FLEET, "skq")

    def audit(self, cfg, decisions=None, expected=(), unresolved=()):
        return t.caddy_route_audit(cfg, set(self.MANAGED), decisions or {}, list(expected), list(unresolved), self.INV)

    def test_managed_hosts_are_closed_by_the_rewrite(self):
        r = self.audit(self.cfg(self.route("api.sk.test", "api:4000"), self.route("*.schools.sk.test", "portal:3000")))
        self.assertTrue(r["ok"]); self.assertEqual(len(r["maintained"]), 2)

    def test_a_site_that_reaches_nothing_of_school_kit_is_unrelated(self):
        r = self.audit(self.cfg(self.route("betgenius.test"), self.route("other.test", "bg-app:9000"), self.route("o2.test", "172.21.0.2:80")))
        self.assertTrue(r["ok"]); self.assertEqual(len(r["unrelated"]), 3)

    def test_a_compose_service_name_an_alias_and_a_container_name_all_resolve(self):
        for dial in ("api:4000", "api-alias:4000", "skq-api-1:4000", "172.20.0.5:4000", "redis:6379", "render-worker:4001"):
            r = self.audit(self.cfg(self.route("x.example", dial)))
            self.assertFalse(r["ok"], dial); self.assertIn("a School Kit service that a window stops", r["unclassified"][0]["why"], dial)

    def test_an_alias_of_a_front_end_is_a_front_end_not_unrelated(self):
        cfg = self.cfg(self.route("school.example.ng", "custom-portal:3000"))
        r = self.audit(cfg)
        self.assertFalse(r["ok"]); self.assertIn("front end", r["unclassified"][0]["why"])
        self.assertTrue(self.audit(cfg, {"school.example.ng": [("accept-live", "decided")]})["ok"])

    def test_the_real_production_site_files_need_exactly_one_decision_each(self):
        """infra/vps/deploy.sh and deploy-landing.sh write these; neither is closed by the rewrite, both reach front ends only."""
        landing = self.cfg(self.route("schoolkit.ng", "landing:3000"), self.route("www.schoolkit.ng"))
        cbt = self.cfg(self.route("cbt.schoolkit.ng", "cbt:3000"))
        self.assertFalse(self.audit(landing)["ok"]); self.assertFalse(self.audit(cbt)["ok"])
        self.assertTrue(self.audit(landing, {"schoolkit.ng": [("accept-live", "marketing site")]})["ok"])
        self.assertTrue(self.audit(cbt, {"cbt.schoolkit.ng": [("accept-live", "exam app is offline-first")]})["ok"])

    def test_an_enabled_exam_app_that_no_release_has_created_yet_is_a_declared_front_end_never_a_writer(self):
        """The window between the operator's activation steps and the first release that creates the exam app: its site names
        `cbt:3000` and nothing answers yet. A rollback (automatic or by hand) must still be able to close ingress."""
        inv = [c for c in self.INV if c["service"] != "cbt"]
        cfg = self.cfg(self.route("cbt.sk.test", "cbt:3000"))
        decided = {"cbt.sk.test": [("accept-live", "exam app")]}
        def run(declared, decisions):
            return t.caddy_route_audit(cfg, set(self.MANAGED), decisions, [], [], t.declare_frontends(inv, declared))
        self.assertFalse(run([], decided)["ok"])                  # not declared: fails closed as before
        self.assertFalse(run(["cbt"], {})["ok"])                  # declared but undecided: still needs the written decision
        self.assertTrue(run(["cbt"], decided)["ok"])
        # only front ends can be declared; a writer name adds nothing and a route to it stays unresolved
        wcfg = self.cfg(self.route("x.example", "api:4000"))
        r = t.caddy_route_audit(wcfg, set(self.MANAGED), {}, [], [], t.declare_frontends([c for c in inv if c["service"] != "api"], ["api"]))
        self.assertFalse(r["ok"])
        # a service that already has a container is not duplicated
        self.assertEqual(len(t.declare_frontends(self.INV, ["cbt"])), len(self.INV))

    def test_loopback_resolves_through_published_ports(self):
        self.assertFalse(self.audit(self.cfg(self.route("x.example", "127.0.0.1:4000")))["ok"])      # the API's published port
        self.assertTrue(self.audit(self.cfg(self.route("x.example", "localhost:9100")))["ok"])       # another project's port
        r = self.audit(self.cfg(self.route("x.example", "127.0.0.1:9999")))                          # nobody publishes it
        self.assertFalse(r["ok"]); self.assertIn("nothing local answers", r["unclassified"][0]["upstreams"][0])

    def test_a_decision_never_covers_a_writer(self):
        cfg = self.cfg(self.route("school.example.ng", "api-alias:4000"))
        for dec in ([("accept-live", "please")], [("accept-external", "api-alias:4000", "please")]):
            r = self.audit(cfg, {"school.example.ng": dec})
            self.assertFalse(r["ok"]); self.assertTrue(r["invalid_decisions"], dec)

    def test_unknown_and_dynamic_upstreams_fail_closed(self):
        for cfg in (self.cfg(self.route("x.example", "mystery.internal:80")), self.cfg(self.route("x.example", "{http.request.host}:80")),
                    self.cfg(self.route("x.example", "unix//run/app.sock")), self.cfg(self.route("x.example", dynamic=True))):
            self.assertFalse(self.audit(cfg)["ok"])

    def test_dynamic_upstreams_cannot_be_decided(self):
        r = self.audit(self.cfg(self.route("x.example", dynamic=True)), {"x.example": [("accept-live", "no"), ("accept-external", "x", "no")]})
        self.assertFalse(r["ok"])

    def test_an_external_upstream_needs_the_exact_decision_and_must_not_be_local(self):
        cfg = self.cfg(self.route("x.example", "partner.example.com:443"))
        self.assertFalse(self.audit(cfg)["ok"])
        self.assertFalse(self.audit(cfg, {"x.example": [("accept-live", "wrong kind")]})["ok"])
        self.assertFalse(self.audit(cfg, {"x.example": [("accept-external", "other.example.com:443", "wrong dial")]})["ok"])
        r = self.audit(cfg, {"x.example": [("accept-external", "partner.example.com:443", "a partner's site")]})
        self.assertTrue(r["ok"]); self.assertEqual(r["accepted_external"], ["x.example"])
        local = self.cfg(self.route("y.example", "10.0.0.9:80"))        # a private address nothing in Docker answers to
        self.assertFalse(self.audit(local, {"y.example": [("accept-external", "10.0.0.9:80", "x")]})["ok"])

    def test_a_route_with_no_host_that_reaches_school_kit_is_rejected(self):
        self.assertFalse(self.audit(self.cfg(self.route(None, "web:3000")))["ok"])

    def test_nested_upstreams_are_found(self):
        r = {"match": [{"host": ["deep.example"]}], "handle": [{"handler": "subroute", "routes": [{"handle": [{"handler": "subroute", "routes": [
            {"handle": [{"handler": "reverse_proxy", "upstreams": [{"dial": "redis:6379"}]}]}]}]}]}]}
        self.assertFalse(self.audit(self.cfg(r))["ok"])

    def test_a_site_file_host_missing_from_the_adapted_config_is_reported(self):
        r = self.audit(self.cfg(self.route("api.sk.test", "api:4000")), expected=["api.sk.test", "custom.school.test"])
        self.assertFalse(r["ok"]); self.assertEqual(r["missing"], ["custom.school.test"])

    def test_an_unresolvable_site_address_fails_closed(self):
        self.assertFalse(self.audit(self.cfg(), unresolved=["cbt.caddy: {$CBT_HOST}"])["ok"])

    def test_a_container_on_the_host_network_is_unknown_not_assumed_safe(self):
        inv = t.docker_inventory([container("weird", "api", hostnet=True)], "skq")
        self.assertEqual(t.resolve_dial("127.0.0.1:4000", inv)[0], "unknown")

    def test_site_file_hosts_resolve_placeholders_and_ports(self):
        text = "{$CBT_HOST} {\n\treverse_proxy cbt:3000\n}\nhttp://custom.school.test:8080 {\n\trespond ok\n}\n(snippet) {\n}\nimport x\n"
        hosts, bad = t.site_file_hosts(text, {"CBT_HOST": "cbt.sk.test"})
        self.assertEqual((hosts, bad), (["cbt.sk.test", "custom.school.test"], []))
        hosts, bad = t.site_file_hosts("{$NOPE} {\n}\n", {})
        self.assertEqual((hosts, bad), ([], ["{$NOPE}"]))

    def test_cli_rejects_and_accepts(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "sites"))
            with open(os.path.join(d, "deploy.env"), "w") as fh:
                fh.write("API_HOST=api.sk.test\nWEB_HOST=app.sk.test\nPORTAL_HOST=portal.sk.test\n")
            with open(os.path.join(d, "sites", "school-addresses.caddy"), "w") as fh:
                fh.write("*.schools.sk.test {\n\trespond ok\n}\n")
            with open(os.path.join(d, "sites", "zz-custom.caddy"), "w") as fh:
                fh.write("school.example.ng {\n\treverse_proxy custom-portal:3000\n}\n")
            with open(os.path.join(d, "adapted.json"), "w") as fh:
                json.dump(self.cfg(self.route("api.sk.test", "api:4000"), self.route("*.schools.sk.test"), self.route("school.example.ng", "custom-portal:3000")), fh)
            with open(os.path.join(d, "inv.json"), "w") as fh:
                json.dump(FLEET, fh)
            args = ["caddy-route-audit", os.path.join(d, "adapted.json"), "--env-file", os.path.join(d, "deploy.env"), "--sites-dir", os.path.join(d, "sites"),
                    "--decisions", os.path.join(d, "decisions.conf"), "--containers", os.path.join(d, "inv.json"), "--project", "skq"]
            self.assertEqual(t.main(args), 3)
            with open(os.path.join(d, "decisions.conf"), "w") as fh:
                fh.write("# operator decisions\nschool.example.ng accept-live parents reach the portal read-only during a window\n")
            self.assertEqual(t.main(args), 0)


class CaddyMountVerification(unittest.TestCase):
    """Review 2: the container must read exactly the host's files, in every state of them; anything unverifiable blocks."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.d = self.tmp.name
        os.makedirs(os.path.join(self.d, "sites"))
        self.cf = os.path.join(self.d, "Caddyfile")
        with open(self.cf, "w") as fh:
            fh.write("{$API_HOST} {\n}\n")
        with open(os.path.join(self.d, "sites", "a.caddy"), "w") as fh:
            fh.write("a.test {\n}\n")
        self.cwd = os.getcwd(); os.chdir(self.d)

    def tearDown(self):
        os.chdir(self.cwd); self.tmp.cleanup()

    def facts(self, **over):
        import hashlib
        st = os.stat("Caddyfile"); real = os.path.realpath("Caddyfile"); sites = os.path.realpath("sites")
        sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()  # noqa: E731
        f = {"mounts": [{"Type": "bind", "Source": real, "Destination": "/etc/caddy/Caddyfile"}, {"Type": "bind", "Source": sites, "Destination": "/etc/caddy/sites"}],
             "host": {"caddyfile_path": real, "caddyfile": {"dev": str(st.st_dev), "ino": str(st.st_ino), "sha": sha("Caddyfile")}, "sites_dir": sites,
                      "sites": {"a.caddy": sha("sites/a.caddy")}},
             "container": {"caddyfile": {"dev": str(st.st_dev), "ino": str(st.st_ino), "sha": sha("Caddyfile")}, "sites": {"a.caddy": sha("sites/a.caddy")}},
             "errors": []}
        for k, v in over.items():
            f[k] = v
        return f

    def test_a_consistent_mount_is_verified_in_every_content_state(self):
        self.assertEqual(t.caddy_mount_verify(self.facts()), [])

    def test_an_inaccessible_container_blocks(self):
        self.assertTrue(t.caddy_mount_verify(self.facts(container=None)))
        self.assertTrue(t.caddy_mount_verify(self.facts(container={"caddyfile": None, "sites": None})))

    def test_a_missing_or_foreign_mount_source_blocks(self):
        f = self.facts(); f["mounts"] = []
        self.assertTrue(any("not a bind mount" in r for r in t.caddy_mount_verify(f)))
        f = self.facts(); f["mounts"][0]["Source"] = "/somewhere/else/Caddyfile"
        self.assertTrue(any("source" in r for r in t.caddy_mount_verify(f)))
        f = self.facts(); f["mounts"][0]["Type"] = "volume"
        self.assertTrue(t.caddy_mount_verify(f))

    def test_a_directory_mount_of_the_right_source_is_accepted(self):
        f = self.facts(); f["mounts"] = [{"Type": "bind", "Source": self.d, "Destination": "/etc/caddy"}]
        self.assertEqual(t.caddy_mount_verify(f), [])

    def test_a_different_inode_or_device_blocks_even_with_identical_content(self):
        f = self.facts(); f["container"]["caddyfile"]["ino"] = "999999"
        self.assertTrue(any("device:inode" in r for r in t.caddy_mount_verify(f)))
        f = self.facts(); f["container"]["caddyfile"]["dev"] = "1"
        self.assertTrue(any("device:inode" in r for r in t.caddy_mount_verify(f)))

    def test_different_content_blocks(self):
        f = self.facts(); f["container"]["caddyfile"]["sha"] = "0" * 64
        self.assertTrue(any("content" in r for r in t.caddy_mount_verify(f)))

    def test_site_files_are_compared_by_name_and_content(self):
        f = self.facts(); f["container"]["sites"] = {}
        self.assertTrue(any("not visible to Caddy" in r for r in t.caddy_mount_verify(f)))
        f = self.facts(); f["container"]["sites"]["extra.caddy"] = "1" * 64
        self.assertTrue(any("not on the host" in r for r in t.caddy_mount_verify(f)))
        f = self.facts(); f["container"]["sites"]["a.caddy"] = "2" * 64
        self.assertTrue(any("differs" in r for r in t.caddy_mount_verify(f)))
        f = self.facts(); f["container"]["sites"] = None
        self.assertTrue(any("could not be read" in r for r in t.caddy_mount_verify(f)))

    def test_cli_facts_from_captured_text(self):
        import hashlib
        st = os.stat("Caddyfile"); sha = hashlib.sha256(open("Caddyfile", "rb").read()).hexdigest(); ssha = hashlib.sha256(open("sites/a.caddy", "rb").read()).hexdigest()
        real, sites = os.path.realpath("Caddyfile"), os.path.realpath("sites")
        json.dump([{"Type": "bind", "Source": real, "Destination": "/etc/caddy/Caddyfile"}, {"Type": "bind", "Source": sites, "Destination": "/etc/caddy/sites"}], open("m.json", "w"))
        open("cstat", "w").write(f"{st.st_dev} {st.st_ino}\n"); open("csha", "w").write(f"{sha}  /etc/caddy/Caddyfile\n"); open("csites", "w").write(f"{ssha}  /etc/caddy/sites/a.caddy\n")
        args = ["caddy-mount-verify", "--mounts", "m.json", "--cstat", "cstat", "--csha", "csha", "--csites", "csites"]
        self.assertEqual(t.main(args), 0)
        os.unlink("cstat")                                                 # exec failed: unverifiable
        self.assertEqual(t.main(args), 3)


if __name__ == "__main__":
    unittest.main()
