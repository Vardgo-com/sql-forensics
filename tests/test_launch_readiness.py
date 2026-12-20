#!/usr/bin/env python3
"""BD-022 launch-readiness tests: HTTP bundle (web-deploy/), Worker, and HTTP end-to-end checks.

Run together with the BD-021 suite:  python3 -m unittest discover -s tests -v
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
import xml.etree.ElementTree as ET

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web-deploy")
WORKER = os.path.join(ROOT, "worker")
NODE = shutil.which("node")
CHROME = shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("chromium-browser")
MIB25 = 25 * 1024 * 1024
EXPECTED_CSP = ("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self' https://sql-forensics-telemetry.emzaro.workers.dev; "
                "img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def walk_files(base):
    for d, _, fs in os.walk(base):
        for f in fs:
            p = os.path.join(d, f)
            yield os.path.relpath(p, base), p


class WebDeployStaticTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        subprocess.run([sys.executable, os.path.join(ROOT, "build.py")], cwd=ROOT, check=True, capture_output=True)

    def read(self, rel):
        with open(os.path.join(WEB, rel), encoding="utf-8") as f:
            return f.read()

    def test_expected_files_present(self):
        for f in ["index.html", "style.css", "scenarios.js", "beacon.js", "app.js", "engine-loader.js", "config.js", "web-config.js",
                  "_headers", "feed.xml", "robots.txt", "sitemap.xml", "vendor/pglite-bundle.js", "vendor/pglite.data", "vendor/pglite.wasm",
                  "vendor/initdb.wasm", "vendor/PGLITE-LICENSE.txt"]:
            self.assertTrue(os.path.isfile(os.path.join(WEB, f)), f)
        self.assertFalse(os.path.exists(os.path.join(WEB, "vendor", "pglite-assets.js")), "base64 blob must not ship in HTTP bundle")

    def test_every_file_well_under_cloudflare_pages_25mib_limit(self):
        sizes = {rel: os.path.getsize(p) for rel, p in walk_files(WEB)}
        for rel, n in sizes.items():
            self.assertLess(n, MIB25, rel)
        self.assertLess(max(sizes.values()), 12 * 1024 * 1024)
        self.assertLess(sum(sizes.values()), 20 * 1024 * 1024)

    def test_binary_engine_assets_are_real_binaries_identical_to_vendored(self):
        import base64
        with open(os.path.join(ROOT, "site", "vendor", "pglite-assets.js"), encoding="utf-8") as f:
            src = f.read()
        for key, fn in [("__PGLITE_FSB__", "pglite.data"), ("__PGLITE_WASM__", "pglite.wasm"), ("__PGLITE_INIT__", "initdb.wasm")]:
            m = re.search(key + r"\s*=\s*['\"]([^'\"]*)['\"]", src)
            with open(os.path.join(WEB, "vendor", fn), "rb") as f:
                data = f.read()
            self.assertEqual(data, base64.b64decode(m.group(1)), fn)
        with open(os.path.join(WEB, "vendor", "pglite.wasm"), "rb") as f:
            self.assertEqual(f.read(4), b"\x00asm")

    def test_offline_site_still_uses_embedded_assets(self):
        with open(os.path.join(ROOT, "site", "index.html"), encoding="utf-8") as f:
            html = f.read()
        self.assertIn("vendor/pglite-assets.js", html)
        self.assertNotIn("engine-loader.js", html)
        self.assertIn("Local private test build", html)

    def test_headers_file_security_policy(self):
        h = self.read("_headers")
        self.assertIn("Content-Security-Policy: " + EXPECTED_CSP, h)
        self.assertIn("X-Content-Type-Options: nosniff", h)
        self.assertIn("Referrer-Policy: strict-origin-when-cross-origin", h)

    def test_no_inline_scripts_or_styles(self):
        html = self.read("index.html")
        for m in re.finditer(r"<script\b([^>]*)>(.*?)<\/script>", html, flags=re.S):
            if 'type="application/ld+json"' in m.group(1):
                parsed = json.loads(m.group(2))
                self.assertEqual(parsed.get("@type"), "WebApplication")
                continue
            self.assertIn("src=", m.group(1), "inline script found")
            self.assertEqual(m.group(2).strip(), "", "inline script body found")
        self.assertNotRegex(html, r"<style\b")
        self.assertNotRegex(html, r"\sstyle=")
        self.assertNotRegex(html, r"\son[a-z]+=")

    def test_only_same_origin_resources_referenced(self):
        html = self.read("index.html")
        html_no_canonical = re.sub(r'<link\s+rel="canonical"\s+href="https://sql-forensics\.pages\.dev/">', '', html)
        for ref in re.findall(r'(?:src|href)\s*=\s*"([^"]+)"', html_no_canonical):
            if ref.startswith("data:"):
                continue
            self.assertFalse(re.match(r"^(https?:)?//", ref), ref)
            self.assertTrue(os.path.exists(os.path.join(WEB, ref)), "missing " + ref)

    def test_no_storage_apis_in_http_bundle_code(self):
        for rel, p in walk_files(WEB):
            if not rel.endswith(".js") or rel.startswith("vendor/pglite-bundle"):
                continue
            with open(p, encoding="utf-8") as f:
                src = re.sub(r"/\*.*?\*/", "", f.read(), flags=re.S)
            for api in ["localStorage.", "localStorage[", "sessionStorage.", "sessionStorage[", "document.cookie", "indexedDB.open", "caches.open"]:
                self.assertNotIn(api, src, rel + " uses " + api)

    def test_telemetry_endpoint_and_community_link_config(self):
        cfg = self.read("config.js")
        self.assertIn('"telemetryEndpoint": "https://sql-forensics-telemetry.emzaro.workers.dev/collect"', cfg)
        self.assertIn('"communityUrl": ""', cfg)
        self.assertIn('id="community-slot" hidden', self.read("index.html"))

    def test_privacy_and_licensing_section(self):
        html = self.read("index.html")
        for t in ["Privacy &amp; Licensing", "Zero cookies", "no localStorage, no sessionStorage", "Zero IP or personal-data storage",
                  "Anonymous aggregate counters", "Synthetic training data", 'href="vendor/PGLITE-LICENSE.txt"', "passed", "unsolved"]:
            self.assertIn(t, html, t)
        self.assertIn("Apache License", self.read("vendor/PGLITE-LICENSE.txt"))
        self.assertNotIn("Local private test build", html)

    def test_atom_feed_valid_with_three_scenarios_and_no_pii(self):
        tree = ET.parse(os.path.join(WEB, "feed.xml"))
        ns = {"a": "http://www.w3.org/2005/Atom"}
        entries = tree.getroot().findall("a:entry", ns)
        self.assertEqual(len(entries), 6)
        ids = [e.find("a:id", ns).text for e in entries]
        self.assertEqual(ids, [
            "urn:sql-forensics:scenario:dup-import",
            "urn:sql-forensics:scenario:missing-index",
            "urn:sql-forensics:scenario:failed-migration",
            "urn:sql-forensics:guide:duplicate-rows-retried-import",
            "urn:sql-forensics:guide:missing-index-explain-seq-scan",
            "urn:sql-forensics:guide:half-applied-migration-orphaned-fk",
        ])
        text = self.read("feed.xml")
        self.assertNotRegex(text, r"[\w.+-]+@[\w-]+\.[\w.]+")

    def test_feedback_for_unsolved_participants_wired(self):
        app = self.read("app.js")
        self.assertIn("Couldn't solve? Give 10-second feedback", app.replace("\\'", "'"))
        self.assertIn("outcome: outcomeOf(p)", app)
        self.assertIn("p.fails >= 2 || p.resets >= 1", app)

    def test_web_deploy_static_html_has_no_local_telemetry_contradiction(self):
        web_html = self.read("index.html")
        self.assertNotIn("disabled in this local build", web_html)
        self.assertNotIn("stays in this page only", web_html)
        self.assertIn("Telemetry is enabled on this deployment", web_html)
        self.assertIn("https://sql-forensics-telemetry.emzaro.workers.dev/collect", web_html)
        with open(os.path.join(ROOT, "site", "index.html"), encoding="utf-8") as f:
            local_html = f.read()
        self.assertIn("Telemetry is disabled in this local build: nothing leaves this page.", local_html)

    def test_robots_sitemap_and_seo_metadata(self):
        robots = self.read("robots.txt")
        self.assertIn("User-agent: *", robots)
        self.assertIn("Allow: /", robots)
        self.assertIn("Sitemap: https://sql-forensics.pages.dev/sitemap.xml", robots)
        tree = ET.parse(os.path.join(WEB, "sitemap.xml"))
        ns = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9"}
        locs = [u.find("s:loc", ns).text for u in tree.getroot().findall("s:url", ns)]
        self.assertEqual(locs, [
            "https://sql-forensics.pages.dev/",
            "https://sql-forensics.pages.dev/incidents/duplicate-rows-retried-import.html",
            "https://sql-forensics.pages.dev/incidents/missing-index-explain-seq-scan.html",
            "https://sql-forensics.pages.dev/incidents/half-applied-migration-orphaned-fk.html",
            "https://sql-forensics.pages.dev/#dup-import",
            "https://sql-forensics.pages.dev/#missing-index",
            "https://sql-forensics.pages.dev/#failed-migration",
            "https://sql-forensics.pages.dev/feed.xml",
        ])
        html = self.read("index.html")
        for tag in ['property="og:title"', 'property="og:description"', 'property="og:url"',
                    'name="twitter:card"', 'rel="canonical"', 'type="application/ld+json"']:
            self.assertIn(tag, html, tag)

    def test_share_copy_button_wired(self):
        app = self.read("app.js")
        self.assertIn("Copy challenge link", app)
        self.assertIn("Beacon.track('share_copy'", app)

    def test_incident_guides_and_indexnow_verification(self):
        guides = [
            ("duplicate-rows-retried-import.html", "dup-import"),
            ("missing-index-explain-seq-scan.html", "missing-index"),
            ("half-applied-migration-orphaned-fk.html", "failed-migration"),
        ]
        idx_html = self.read("index.html")
        self.assertIn("Incident debugging guides:", idx_html)
        for slug, sid in guides:
            rel = "incidents/" + slug
            self.assertIn('href="' + rel + '"', idx_html)
            html = self.read(rel)
            self.assertIn('rel="canonical" href="https://sql-forensics.pages.dev/' + rel + '"', html)
            self.assertIn('property="og:type" content="article"', html)
            self.assertIn('href="../?ref=search#' + sid + '"', html)
            self.assertIn('href="../style.css"', html)
            self.assertIn("Privacy &amp; Licensing", html)
            self.assertNotRegex(html, r"<style\b")
            self.assertNotRegex(html, r"\sstyle=")
            self.assertNotRegex(html, r"\son[a-z]+=")
            for m in re.finditer(r"<script\b([^>]*)>(.*?)<\/script>", html, flags=re.S):
                self.assertIn('type="application/ld+json"', m.group(1))
                parsed = json.loads(m.group(2))
                self.assertEqual(parsed.get("@type"), "TechArticle")
        with open(os.path.join(ROOT, "deploy-config.json"), encoding="utf-8") as f:
            idx_id = json.load(f).get("indexnow_verification", "")
        self.assertRegex(idx_id, r"^[0-9a-f]{32}$")
        self.assertEqual(self.read(idx_id + ".txt"), idx_id)


@unittest.skipUnless(NODE, "Node.js not available")
class WorkerTests(unittest.TestCase):
    def test_worker_unit_tests_pass(self):
        p = subprocess.run([NODE, "--test", os.path.join(WORKER, "tests", "worker.test.mjs")], capture_output=True, text=True, timeout=120)
        m = re.search(r"^# pass (\d+)|^ℹ pass (\d+)", p.stdout, flags=re.M)
        self.assertEqual(p.returncode, 0, p.stdout[-3000:] + p.stderr[-2000:])
        self.assertIsNotNone(m)
        self.assertGreaterEqual(int(m.group(1) or m.group(2)), 10)
        self.assertRegex(p.stdout, r"(# fail 0|ℹ fail 0)")

    def test_worker_files_and_no_secrets(self):
        for f in ["src/index.js", "src/schema.js", "schema.sql", "wrangler.toml", "package.json"]:
            self.assertTrue(os.path.isfile(os.path.join(WORKER, f)), f)
        with open(os.path.join(WORKER, "wrangler.toml"), encoding="utf-8") as f:
            toml = f.read()
        self.assertRegex(toml, r'database_id\s*=\s*"[0-9a-f-]{36}"')
        self.assertIn('ALLOWED_ORIGINS = "https://sql-forensics.pages.dev"', toml)
        self.assertNotRegex(toml, r"(api_token|account_id)\s*=")


@unittest.skipUnless(NODE and CHROME, "Node.js or Chrome not available")
class HttpEndToEndTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        subprocess.run([sys.executable, os.path.join(ROOT, "build.py")], cwd=ROOT, check=True, capture_output=True)
        cls.tmp = tempfile.mkdtemp(prefix="sqlf-http-e2e-")
        cls.shots = os.path.join(ROOT, "..", "review-artifacts")
        os.makedirs(cls.shots, exist_ok=True)
        cls.port = free_port()
        cls.base = "http://127.0.0.1:%d" % cls.port
        cls.server = subprocess.Popen([NODE, os.path.join(ROOT, "tests", "serve_web_deploy.js"), WEB, str(cls.port), "--worker"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        for _ in range(50):
            try:
                urllib.request.urlopen(cls.base + "/", timeout=1).read()
                break
            except Exception:
                time.sleep(0.1)
        # response headers as served with _headers rules
        cls.resp_headers = urllib.request.urlopen(cls.base + "/", timeout=5).headers
        p = subprocess.run([NODE, os.path.join(ROOT, "tests", "http_e2e.js"), CHROME, cls.base, cls.tmp, cls.shots],
                           capture_output=True, text=True, timeout=300)
        if p.returncode != 0:
            raise AssertionError("http e2e failed: " + p.stderr[-3000:])
        cls.o = json.loads(p.stdout)

    @classmethod
    def tearDownClass(cls):
        cls.server.terminate()
        try:
            cls.server.wait(timeout=5)
        except Exception:
            cls.server.kill()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_security_headers_served(self):
        self.assertEqual(self.resp_headers.get("Content-Security-Policy"), EXPECTED_CSP)
        self.assertEqual(self.resp_headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(self.resp_headers.get("Referrer-Policy"), "strict-origin-when-cross-origin")

    def test_page_loads_real_postgres_over_http_with_separate_assets(self):
        for c in self.o["checks"]:
            with self.subTest(c["name"]):
                self.assertTrue(c["pass"], c)
        urls = [r["url"] for r in self.o["responses"]]
        for a in ["/vendor/pglite.wasm", "/vendor/pglite.data", "/vendor/initdb.wasm"]:
            self.assertTrue(any(u.endswith(a) for u in urls), a)
        self.assertFalse(any("pglite-assets.js" in u for u in urls))

    def test_unsolved_feedback_via_manual_trigger(self):
        s = self.o["scenarios"]["dup-import"]
        self.assertTrue(s["fbOnOpen"]["triggerVisible"])
        self.assertTrue(s["fbAfterOneFail"]["triggerVisible"])
        self.assertFalse(s["fbAfterOneFail"]["panelShown"])
        self.assertTrue(s["fbAfterTriggerClick"]["panelShown"])
        self.assertEqual(s["fbAfterTriggerClick"]["outcome"], "unsolved")
        self.assertEqual(s["afterCorrect"], "PASSED")
        self.assertEqual(s["fbAfterPass"]["outcome"], "passed")

    def test_unsolved_feedback_surfaced_after_two_failed_checks_and_after_reset(self):
        s = self.o["scenarios"]["missing-index"]
        self.assertTrue(s["fbAfterOneFail"]["triggerVisible"])
        self.assertFalse(s["fbAfterOneFail"]["panelShown"])
        self.assertEqual(s["afterWrong"], "NOT YET SOLVED")
        self.assertTrue(s["fbAfterTwoFails"]["panelShown"])
        self.assertEqual(s["fbAfterTwoFails"]["outcome"], "unsolved")
        self.assertTrue(s["fbAfterReset"]["panelShown"])
        self.assertEqual(s["afterCorrect"], "PASSED")
        self.assertEqual(s["fbAfterPass"]["outcome"], "passed")
        s3 = self.o["scenarios"]["failed-migration"]
        self.assertTrue(s3["fbAfterReset"]["panelShown"])
        self.assertEqual(s3["fbAfterReset"]["outcome"], "unsolved")
        self.assertEqual(s3["afterCorrect"], "PASSED")

    def test_real_posts_received_with_outcome_split_and_channel_tag(self):
        posts = [c["body"] for c in self.o["collected"]]
        self.assertEqual(len(posts), len(self.o["postRequests"]), "every telemetry POST was received by the collector")
        self.assertEqual(len(posts), len(self.o["beaconEvents"]) + 1, "in-page events of load 1 plus page_load of load 2")
        self.assertTrue(all(u.endswith("/collect") for u in self.o["postRequests"]))
        self.assertEqual(len(self.o["postRequests"]), len(posts))
        for c in self.o["collected"]:
            self.assertIsNone(c["headers"]["cookie"])
            self.assertIsNone(c["headers"]["referer"], "referrerPolicy no-referrer on telemetry POST")
            self.assertTrue(set(c["body"]) <= {"event", "scenario_id", "outcome", "choice", "ref"})
            self.assertIn(c["body"]["ref"], ["hn", "direct"])
        self.assertTrue(all(p["ref"] == "hn" for p in posts[:-1]), "first load used ?ref=hn")
        self.assertEqual(posts[-1], {"event": "page_load", "ref": "direct"}, "second load without tag/referrer is direct")
        names = [p["event"] for p in posts]
        for n in ["page_load", "scenario_start", "scenario_check_fail", "scenario_pass", "depth_bucket", "fidelity_vote", "wtp_vote"]:
            self.assertIn(n, names)
        fid_unsolved = [p for p in posts if p["event"] == "fidelity_vote" and p["outcome"] == "unsolved"]
        fid_passed = [p for p in posts if p["event"] == "fidelity_vote" and p["outcome"] == "passed"]
        wtp_unsolved = [p for p in posts if p["event"] == "wtp_vote" and p["outcome"] == "unsolved"]
        wtp_passed = [p for p in posts if p["event"] == "wtp_vote" and p["outcome"] == "passed"]
        self.assertEqual(len(fid_unsolved), 2)
        self.assertEqual(len(fid_passed), 2)
        self.assertEqual(len(wtp_unsolved), 2)
        self.assertEqual(len(wtp_passed), 2)

    def test_worker_stored_daily_aggregates_split_by_outcome(self):
        rows = self.o["summary"]["daily"]
        self.assertTrue(rows)
        for r in rows:
            self.assertEqual(set(r), {"date_utc", "event", "scenario_id", "outcome", "choice", "ref", "count"})
        got = {(r["event"], r["scenario_id"], r["outcome"], r["choice"]): r["count"] for r in rows}
        self.assertEqual(got[("fidelity_vote", "dup-import", "unsolved", "partial_need_shell")], 1)
        self.assertEqual(got[("fidelity_vote", "dup-import", "passed", "yes_realistic")], 1)
        self.assertEqual(got[("wtp_vote", "failed-migration", "unsolved", "free_only")], 1)
        self.assertEqual(got[("wtp_vote", "missing-index", "passed", "team_hiring_99_245mo")], 1)
        self.assertEqual(sum(r["count"] for r in rows), len(self.o["collected"]))

    def test_zero_console_errors_and_no_csp_violations(self):
        self.assertEqual(self.o["cspViolations"], [])
        self.assertEqual(self.o["consoleErrors"], [])

    def test_zero_cross_origin_requests(self):
        self.assertEqual(self.o["crossOriginRequests"], [])

    def test_no_cookies_or_browser_storage(self):
        s = self.o["storage"]
        self.assertEqual(s["cookies"], "")
        self.assertEqual(s["local"], 0)
        self.assertEqual(s["session"], 0)
        self.assertIn(s["idb"], [0, "n/a"])
        self.assertIn(s["cacheStorage"], [0, "n/a"])

    def test_mobile_rendering_no_horizontal_overflow(self):
        self.assertFalse(self.o["mobileOverflow"])
        self.assertTrue(self.o["mobileFeedbackVisible"])

    def test_feed_and_license_reachable(self):
        self.assertEqual(self.o["feed"]["status"], 200)
        self.assertEqual(self.o["feed"]["entries"], 6)
        self.assertEqual(self.o["license"], 200)
        self.assertTrue(self.o["feedLinkVisible"])
        self.assertTrue(self.o["communityHidden"])

    def test_screenshots_written(self):
        for f in ["sql-forensics-web-desktop-1440x900.png", "sql-forensics-web-mobile-390x844.png", "sql-forensics-web-privacy-footer-1440x900.png"]:
            p = os.path.join(self.shots, f)
            self.assertTrue(os.path.exists(p) and os.path.getsize(p) > 10000, f)


if __name__ == "__main__":
    unittest.main(verbosity=2)


@unittest.skipUnless(NODE and CHROME, "Node.js or Chrome not available")
class HashPermalinkTests(unittest.TestCase):
    def test_scenario_hash_routing(self):
        subprocess.run([sys.executable, os.path.join(ROOT, "build.py")], cwd=ROOT, check=True, capture_output=True)
        tmp = tempfile.mkdtemp(prefix="sqlf-hash-e2e-")
        port = free_port()
        base = "http://127.0.0.1:%d" % port
        server = subprocess.Popen([NODE, os.path.join(ROOT, "tests", "serve_web_deploy.js"), WEB, str(port)],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(50):
                try:
                    urllib.request.urlopen(base + "/", timeout=1).read()
                    break
                except Exception:
                    time.sleep(0.1)
            p = subprocess.run([NODE, os.path.join(ROOT, "tests", "hash_e2e.js"), CHROME, base, tmp],
                               capture_output=True, text=True, timeout=180)
            self.assertEqual(p.returncode, 0, p.stderr[-3000:])
            checks = json.loads(p.stdout)["checks"]
            self.assertEqual(len(checks), 7)
            for c in checks:
                with self.subTest(c["name"]):
                    self.assertTrue(c["pass"], c)
        finally:
            server.terminate()
            shutil.rmtree(tmp, ignore_errors=True)
