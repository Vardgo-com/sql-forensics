#!/usr/bin/env python3
"""Tests for the SQL Forensics local test artifact (BD-021).

- Grading tests run the real PGlite engine (PostgreSQL in WASM) in Node.js.
- Beacon tests run in Node.js.
- Static checks verify the site is self-contained (no external URLs, no storage APIs).
- Headless Chrome end-to-end tests load site/index.html from file://, solve each scenario
  correctly and incorrectly, check grading, polls, storage and network requests.

Run: python3 -m unittest discover -s tests -v
Skipped suites (missing node/Chrome/PGlite) are reported as skips, not passes.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(ROOT, "site")
PGLITE = os.path.join(ROOT, "node_modules", "@electric-sql", "pglite", "dist", "index.js")
NODE = shutil.which("node")
CHROME = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")

GRADING_RUNNER = r"""
const SQLF = require(process.argv[1] + '/src/scenarios.js');
(async () => {
  const { PGlite } = await import(process.argv[2]);
  const out = { engine: null, scenarios: [] };
  async function fresh(s) { const db = new PGlite(); await db.exec(s.seed); if (s.before) await s.before(db); return db; }
  for (const s of SQLF.scenarios) {
    const r = { id: s.id, wrong: [], alternatives: [] };
    let db = await fresh(s);
    if (!out.engine) out.engine = (await db.query('select version() v')).rows[0].v;
    r.initial = await SQLF.gradeScenario(db, s);
    await db.close();
    db = await fresh(s);
    r.referenceRun = await SQLF.runUserSql(db, s.reference);
    r.reference = await SQLF.gradeScenario(db, s);
    await db.close();
    for (const w of s.wrong) {
      db = await fresh(s);
      const run = await SQLF.runUserSql(db, w.sql);
      r.wrong.push({ name: w.name, runOk: run.ok, grade: await SQLF.gradeScenario(db, s) });
      await db.close();
    }
    for (const w of s.alternatives) {
      db = await fresh(s);
      const run = await SQLF.runUserSql(db, w.sql);
      r.alternatives.push({ name: w.name, runOk: run.ok, error: run.error, grade: await SQLF.gradeScenario(db, s) });
      await db.close();
    }
    // syntax error handling + recovery from a failed explicit transaction
    db = await fresh(s);
    const bad = await SQLF.runUserSql(db, 'SELEC nonsense;');
    const afterBad = await SQLF.runUserSql(db, 'SELECT 1 AS x;');
    const failedTx = await SQLF.runUserSql(db, 'BEGIN; SELECT * FROM no_such_table; SELECT 2;');
    const afterTx = await SQLF.runUserSql(db, 'SELECT 1 AS x;');
    r.errors = { badOk: bad.ok, badMsg: bad.error, afterBadOk: afterBad.ok, failedTxOk: failedTx.ok, afterTxOk: afterTx.ok };
    r.afterErrors = await SQLF.gradeScenario(db, s);
    await db.close();
    out.scenarios.push(r);
  }
  // metadata checks
  out.meta = SQLF.scenarios.map(s => ({ id: s.id, hint: s.hint, brief: s.brief.join(' '), reference: s.reference }));
  console.log(JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
"""

BEACON_RUNNER = r"""
const B = require(process.argv[1] + '/src/beacon.js');
const out = {};
out.defaultMode = B.mode();
out.disabled = B.track('scenario_start', { scenario_id: 'dup-import' });
out.unknownEvent = B.track('email_captured', { email: 'a@b.c' });
out.extraProp = B.track('scenario_start', { scenario_id: 'dup-import', user_id: 'x' });
out.badValue = B.track('fidelity_vote', { scenario_id: 'dup-import', outcome: 'passed', choice: 'maybe' });
out.freeText = B.track('wtp_vote', { scenario_id: 'dup-import', outcome: 'passed', choice: 'call me at 12345' });
out.missingOutcome = B.track('fidelity_vote', { scenario_id: 'dup-import', choice: 'yes_realistic' });
out.badOutcome = B.track('wtp_vote', { scenario_id: 'dup-import', outcome: 'gave_up', choice: 'free_only' });
out.legacyNames = [B.track('scenario_started', { scenario_id: 'dup-import' }), B.track('scenario_passed', { scenario_id: 'dup-import' })];
out.badRef = B.track('page_load', { ref: 'https://example.com/path' });
B.setRef('reddit');
out.refDefault = B.validate('page_load', {});
out.passedVote = B.validate('fidelity_vote', { scenario_id: 'dup-import', outcome: 'passed', choice: 'yes_realistic' });
out.unsolvedVote = B.validate('fidelity_vote', { scenario_id: 'dup-import', outcome: 'unsolved', choice: 'yes_realistic' });
out.refs = [
  B.classifyRef('?ref=hn', '', 'x'), B.classifyRef('?ref=devto', '', 'x'), B.classifyRef('?ref=HN', '', 'x'),
  B.classifyRef('?ref=newsletter', 'https://news.ycombinator.com/', 'x'),
  B.classifyRef('', '', 'x'), B.classifyRef('', 'https://news.ycombinator.com/item?id=1', 'x'),
  B.classifyRef('', 'https://dev.to/someone', 'x'), B.classifyRef('', 'https://old.reddit.com/r/PostgreSQL/', 'x'),
  B.classifyRef('', 'https://github.com/a/b', 'x'), B.classifyRef('', 'https://someone.github.io/p', 'x'),
  B.classifyRef('', 'https://example.org/', 'x'), B.classifyRef('', 'https://my.site/', 'my.site'),
  B.classifyRef('', 'not a url', 'x'), B.classifyRef('?ref=direct', 'https://dev.to/', 'x'),
  B.classifyRef('?ref=pglite', '', 'x'), B.classifyRef('?ref=awesome', '', 'x'),
  B.classifyRef('?ref=search', '', 'x'), B.classifyRef('?ref=directory', '', 'x'),
  B.classifyRef('?ref=share', '', 'x'), B.classifyRef('', 'https://www.bing.com/search?q=postgres', 'x'),
  B.classifyRef('', 'https://www.google.com/', 'x')
];
let calls = [];
B.configure({ mode: 'send', endpoint: 'https://example.invalid/collect', transport: (ep, e) => calls.push([ep, e]) });
out.sendMode = B.track('wtp_vote', { scenario_id: 'missing-index', outcome: 'unsolved', choice: 'free_only' });
out.sendCalls = calls;
B.configure({ mode: 'disabled' });
out.backToDisabled = B.mode();
out.buckets = [B.attemptsBucket(1), B.attemptsBucket(3), B.attemptsBucket(4), B.hintsBucket(0), B.hintsBucket(2)];
out.passChoice = B.passChoice(2, 1);
out.events = B.events();
out.schemaEvents = Object.keys(B.schema).sort();
console.log(JSON.stringify(out));
"""


@unittest.skipUnless(NODE and os.path.exists(PGLITE), "Node.js or vendored PGlite (npm install) not available")
class GradingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        p = subprocess.run([NODE, "-e", GRADING_RUNNER, ROOT, PGLITE], capture_output=True, text=True, timeout=300)
        if p.returncode != 0:
            raise AssertionError("grading runner failed: " + p.stderr[-2000:])
        cls.out = json.loads(p.stdout)
        cls.by_id = {s["id"]: s for s in cls.out["scenarios"]}

    def test_engine_is_postgresql(self):
        self.assertIn("PostgreSQL", self.out["engine"])

    def test_exactly_three_scenarios(self):
        self.assertEqual(len(self.out["scenarios"]), 3)
        self.assertEqual([s["id"] for s in self.out["scenarios"]], ["dup-import", "missing-index", "failed-migration"])

    def test_initial_broken_state_fails_every_scenario(self):
        for s in self.out["scenarios"]:
            with self.subTest(s["id"]):
                self.assertFalse(s["initial"]["passed"])
                self.assertTrue(any(not c["pass"] for c in s["initial"]["checks"]))

    def test_reference_fix_passes_every_scenario(self):
        for s in self.out["scenarios"]:
            with self.subTest(s["id"]):
                self.assertTrue(s["referenceRun"]["ok"], s["referenceRun"]["error"])
                self.assertTrue(s["reference"]["passed"], s["reference"]["checks"])

    def test_wrong_fixes_fail(self):
        n = 0
        for s in self.out["scenarios"]:
            self.assertGreaterEqual(len(s["wrong"]), 2)
            for w in s["wrong"]:
                n += 1
                with self.subTest(s["id"] + ": " + w["name"]):
                    self.assertFalse(w["grade"]["passed"], w["grade"]["checks"])
        self.assertGreaterEqual(n, 6)

    def test_alternative_correct_fixes_pass(self):
        for s in self.out["scenarios"]:
            for a in s["alternatives"]:
                with self.subTest(s["id"] + ": " + a["name"]):
                    self.assertTrue(a["runOk"], a["error"])
                    self.assertTrue(a["grade"]["passed"], a["grade"]["checks"])

    def test_sql_errors_reported_and_session_recovers(self):
        for s in self.out["scenarios"]:
            with self.subTest(s["id"]):
                e = s["errors"]
                self.assertFalse(e["badOk"])
                self.assertTrue(e["badMsg"])
                self.assertTrue(e["afterBadOk"])
                self.assertFalse(e["failedTxOk"])
                self.assertTrue(e["afterTxOk"], "session stuck after failed transaction")
                self.assertFalse(s["afterErrors"]["passed"])

    def test_hints_do_not_contain_repair_statements(self):
        for m in self.out["meta"]:
            with self.subTest(m["id"]):
                self.assertNotRegex(m["hint"].upper(), r"\b(DELETE|UPDATE|CREATE INDEX|ALTER TABLE|DROP)\b")
                self.assertGreater(len(m["brief"]), 200)


@unittest.skipUnless(NODE, "Node.js not available")
class BeaconTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        p = subprocess.run([NODE, "-e", BEACON_RUNNER, ROOT], capture_output=True, text=True, timeout=60)
        if p.returncode != 0:
            raise AssertionError(p.stderr[-2000:])
        cls.o = json.loads(p.stdout)

    def test_disabled_by_default_and_never_sends(self):
        self.assertEqual(self.o["defaultMode"], "disabled")
        self.assertTrue(self.o["disabled"]["accepted"])
        self.assertFalse(self.o["disabled"]["sent"])

    def test_schema_rejects_unknown_or_identifying_payloads(self):
        for k in ["unknownEvent", "extraProp", "badValue", "freeText", "missingOutcome", "badOutcome", "badRef"]:
            with self.subTest(k):
                self.assertFalse(self.o[k]["accepted"])
        for r in self.o["legacyNames"]:
            with self.subTest(k):
                self.assertFalse(self.o[k]["accepted"])

    def test_pluggable_transport_only_when_explicitly_enabled(self):
        self.assertTrue(self.o["sendMode"]["sent"])
        self.assertEqual(len(self.o["sendCalls"]), 1)
        self.assertEqual(self.o["sendCalls"][0][1], {"event": "wtp_vote", "scenario_id": "missing-index", "outcome": "unsolved", "choice": "free_only", "ref": "reddit"})
        self.assertEqual(self.o["backToDisabled"], "disabled")

    def test_buckets(self):
        self.assertEqual(self.o["buckets"], ["1", "2-3", "4+", "0", "1+"])

    def test_rejected_events_not_logged(self):
        self.assertEqual(len(self.o["events"]), 2)

    def test_event_names_match_kpi_design(self):
        self.assertEqual(self.o["schemaEvents"], ["depth_bucket", "engine_load_error", "fidelity_vote", "page_load", "scenario_check_fail", "scenario_pass", "scenario_start", "share_copy", "wtp_vote"])

    def test_feedback_votes_carry_outcome_passed_or_unsolved(self):
        self.assertEqual(self.o["passedVote"]["outcome"], "passed")
        self.assertEqual(self.o["unsolvedVote"]["outcome"], "unsolved")
        self.assertEqual(self.o["refDefault"], {"event": "page_load", "ref": "reddit"})

    def test_coarse_ref_channel_classification(self):
        self.assertEqual(self.o["refs"], ["hn", "devto", "hn", "other", "direct", "hn", "devto", "reddit", "github", "github", "other", "direct", "other", "direct", "pglite", "awesome", "search", "directory", "share", "search", "search"])
        self.assertEqual(self.o["passChoice"], "attempts_2-3__hints_1+")


class StaticSiteTests(unittest.TestCase):
    def read(self, name):
        with open(os.path.join(SITE, name), encoding="utf-8") as f:
            return f.read()

    def test_site_files_present_and_built_from_src(self):
        for f in ["index.html", "style.css", "scenarios.js", "beacon.js", "app.js",
                  "vendor/pglite-bundle.js", "vendor/pglite-assets.js", "vendor/PGLITE-LICENSE.txt"]:
            self.assertTrue(os.path.exists(os.path.join(SITE, f)), f)
        for f in ["index.html", "style.css", "scenarios.js", "beacon.js", "app.js"]:
            with open(os.path.join(ROOT, "src", f), encoding="utf-8") as a, open(os.path.join(SITE, f), encoding="utf-8") as b:
                self.assertEqual(a.read(), b.read(), f + " differs from src; run python3 build.py")

    def test_no_external_resources_referenced(self):
        html = self.read("index.html")
        refs = re.findall(r'(?:src|href)\s*=\s*"([^"]+)"', html)
        self.assertTrue(refs)
        for r in refs:
            if r.startswith("data:"):
                continue
            self.assertFalse(re.match(r'^(https?:)?//', r), "external reference: " + r)
            self.assertTrue(os.path.exists(os.path.join(SITE, r)), "missing local file: " + r)
        for f in ["app.js", "beacon.js", "scenarios.js"]:
            self.assertNotRegex(self.read(f), r'https?://', f + " contains a URL")

    def test_no_network_or_storage_apis_in_app_code(self):
        for f in ["app.js", "beacon.js", "scenarios.js", "index.html"]:
            src = re.sub(r'/\*.*?\*/', '', self.read(f), flags=re.S)  # ignore comments
            for api in ["fetch(", "XMLHttpRequest", "sendBeacon", "WebSocket", "localStorage.", "localStorage[", "window.localStorage", "sessionStorage.", "sessionStorage[", "window.sessionStorage", "document.cookie", "indexedDB", "EventSource"]:
                self.assertNotIn(api, src, f + " uses " + api)

    def test_local_private_note_and_license(self):
        self.assertIn("Local private test build", self.read("index.html"))
        self.assertIn("Apache License", self.read("vendor/PGLITE-LICENSE.txt"))

    def test_poll_options_match_experiment_design(self):
        app = self.read("app.js")
        for v in ["yes_realistic", "partial_need_shell", "no_need_real_vm", "free_only", "ind_pro_9mo", "team_hiring_99_245mo", "contribute_scenarios"]:
            self.assertIn("'" + v + "'", app)


@unittest.skipUnless(NODE and CHROME, "Node.js or Chrome not available")
class BrowserEndToEndTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        subprocess.run([sys.executable, os.path.join(ROOT, "build.py")], cwd=ROOT, check=True, capture_output=True)
        cls.tmp = tempfile.mkdtemp(prefix="sqlf-e2e-")
        cls.shots = os.path.join(ROOT, "..", "review-artifacts")
        os.makedirs(cls.shots, exist_ok=True)
        url = "file://" + os.path.join(SITE, "index.html")
        p = subprocess.run([NODE, os.path.join(ROOT, "tests", "browser_e2e.js"), CHROME, url, cls.tmp, cls.shots],
                           capture_output=True, text=True, timeout=300)
        if p.returncode != 0:
            raise AssertionError("browser e2e failed: " + p.stderr[-3000:])
        cls.o = json.loads(p.stdout)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_page_loads_with_real_postgres_and_three_scenarios(self):
        for c in self.o["checks"]:
            with self.subTest(c["name"]):
                self.assertTrue(c["pass"], c)

    def test_each_scenario_fails_initially_and_on_wrong_solution(self):
        self.assertEqual(len(self.o["scenarios"]), 3)
        for sid, r in self.o["scenarios"].items():
            with self.subTest(sid):
                self.assertEqual(r["initialVerdict"], "NOT YET SOLVED")
                self.assertEqual(r["wrongVerdict"], "NOT YET SOLVED")
                self.assertIn("bad", r["wrongChecks"])
                # BD-022 survivorship-bias fix: after 2 failed checks the optional feedback panel is
                # surfaced to non-passers too, tagged outcome=unsolved.
                self.assertTrue(r["feedbackAfterWrong"])
                self.assertEqual(r["fbAfterSecondFail"]["outcome"], "unsolved")

    def test_each_scenario_passes_on_correct_solution(self):
        for sid, r in self.o["scenarios"].items():
            with self.subTest(sid):
                self.assertEqual(r["correctVerdict"], "PASSED")
                self.assertTrue(all(c == "ok" for c in r["correctChecks"]))

    def test_diagnostics_errors_and_hints_work(self):
        for sid, r in self.o["scenarios"].items():
            with self.subTest(sid):
                self.assertTrue(r["diagnostic"])
                self.assertTrue(r["sqlErrorShown"])
                self.assertTrue(r["hintShown"])
                self.assertGreater(r["briefLen"], 200)

    def test_post_completion_polls_shown_with_designed_options(self):
        for sid, r in self.o["scenarios"].items():
            with self.subTest(sid):
                self.assertTrue(r["feedbackShown"])
                self.assertEqual(r["fidelityOptions"], ["yes_realistic", "partial_need_shell", "no_need_real_vm"])
                self.assertEqual(r["wtpOptions"], ["free_only", "ind_pro_9mo", "team_hiring_99_245mo", "contribute_scenarios"])
                self.assertEqual(r["pollRecorded"], ["Answer recorded on this page only."] * 2)

    def test_beacon_disabled_and_events_recorded_in_memory_only(self):
        self.assertEqual(self.o["beaconMode"], "disabled")
        names = [e["event"] for e in self.o["beaconEvents"]]
        for n in ["page_load", "scenario_start", "scenario_check_fail", "scenario_pass", "depth_bucket", "fidelity_vote", "wtp_vote"]:
            self.assertIn(n, names)
        self.assertEqual([e["choice"] for e in self.o["beaconEvents"] if e["event"] == "depth_bucket"], ["1", "2", "3"])
        self.assertEqual(names.count("page_load"), 1)
        for e in self.o["beaconEvents"]:
            self.assertIn(e["ref"], ["hn", "devto", "reddit", "github", "pglite", "awesome", "search", "directory", "share", "direct", "internal", "other"])
            self.assertTrue(set(e) <= {"event", "scenario_id", "outcome", "choice", "ref"}, e)

    def test_feedback_trigger_unobtrusive_on_open_and_after_one_failed_check(self):
        for sid, r in self.o["scenarios"].items():
            with self.subTest(sid):
                self.assertTrue(r["fbOnOpen"]["triggerVisible"], r["fbOnOpen"])
                self.assertIn("feedback", r["fbOnOpen"]["triggerText"])
                self.assertFalse(r["fbOnOpen"]["panelShown"])
                self.assertTrue(r["fbAfterFirstFail"]["triggerVisible"], r["fbAfterFirstFail"])
                self.assertFalse(r["fbAfterFirstFail"]["panelShown"])

    def test_unsolved_participants_can_submit_feedback_tagged_unsolved(self):
        evs = self.o["beaconEvents"]
        for sid, r in self.o["scenarios"].items():
            with self.subTest(sid):
                self.assertEqual(r["unsolvedPollRecorded"], ["Answer recorded on this page only."] * 2)
                self.assertEqual(r["fbAfterReset"]["outcome"], "unsolved", "panel stays available after reset")
                self.assertEqual(r["verdictAfterReset"], "")
        for name, choice in [("fidelity_vote", "no_need_real_vm"), ("wtp_vote", "free_only")]:
            unsolved = [e for e in evs if e["event"] == name and e["outcome"] == "unsolved" and e["choice"] == choice]
            self.assertEqual(len(unsolved), 3, name)

    def test_passed_participants_feedback_tagged_passed(self):
        evs = self.o["beaconEvents"]
        for sid, r in self.o["scenarios"].items():
            with self.subTest(sid):
                self.assertTrue(r["fbAfterPass"]["panelShown"])
                self.assertEqual(r["fbAfterPass"]["outcome"], "passed")
        for name, choice in [("fidelity_vote", "yes_realistic"), ("wtp_vote", "ind_pro_9mo")]:
            passed = [e for e in evs if e["event"] == name and e["outcome"] == "passed" and e["choice"] == choice]
            self.assertEqual(len(passed), 3, name)

    def test_privacy_and_licensing_footer_present(self):
        with open(os.path.join(SITE, "index.html"), encoding="utf-8") as f:
            html = f.read()
        for t in ["Privacy &amp; Licensing", "Zero cookies", "Zero browser storage (no localStorage, no sessionStorage)", "Zero IP or personal-data storage", "Synthetic training data", "vendor/PGLITE-LICENSE.txt", "passed", "unsolved"]:
            self.assertIn(t, html)
        self.assertIn('id="community-slot" hidden', html)

    def test_zero_outbound_network_requests(self):
        self.assertEqual(self.o["nonLocalRequests"], [])
        self.assertTrue(all(u.startswith("file://") for u in self.o["requests"]), self.o["requests"])
        self.assertGreaterEqual(len(self.o["requests"]), 7)

    def test_no_cookies_or_web_storage_used(self):
        s = self.o["storage"]
        self.assertEqual(s["cookies"], "")
        self.assertIn(s["local"], [0, "blocked:SecurityError"])
        self.assertIn(s["session"], [0, "blocked:SecurityError"])

    def test_no_console_errors(self):
        self.assertEqual(self.o["consoleErrors"], [])

    def test_mobile_layout_has_no_horizontal_overflow(self):
        self.assertFalse(self.o["scenarios"]["dup-import"]["mobileOverflow"])

    def test_screenshots_written(self):
        for f in ["sql-forensics-desktop-1440x900.png", "sql-forensics-mobile-390x844.png"]:
            p = os.path.join(self.shots, f)
            self.assertTrue(os.path.exists(p) and os.path.getsize(p) > 10000, f)


if __name__ == "__main__":
    unittest.main(verbosity=2)
