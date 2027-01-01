import gzip
import io
from random import Random
import subprocess
from copy import deepcopy
from tempfile import TemporaryDirectory
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import quality


class QualityTest(unittest.TestCase):
    def test_rejects_partial_unit_summaries(self):
        cases = {
            "rust": (32, "running 32 tests", "test test_{0} ... ok",
                     "test result: ok. 32 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out"),
            "node": (10, "TAP version 13", "ok {0} - test_{0}",
                     "1..10\n# tests 10\n# suites 0\n# pass 10\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0"),
            "python": (16, "", "test_{0} (unit.Suite.test_{0}) ... ok", "Ran 16 tests in 0.16s\n\nOK"),
        }
        for suite, (count, header, row, summary) in cases.items():
            records = [row.format(index) for index in range(1, count + 1)]
            valid = "\n".join([header, *records, summary])
            failure = row.format(count + 1).replace("... ok", "... FAILED").replace("ok ", "not ok ")
            invalid = valid.replace("0 ignored", "1 ignored").replace("skipped 0", "skipped 1").replace("OK", "OK (skipped=1)")
            with self.subTest(suite=suite), redirect_stdout(io.StringIO()):
                quality.check_units(suite, valid)
                for output in ("", summary, invalid, valid + "\n" + valid, invalid + "\n" + valid, valid + "\n" + invalid,
                               valid.replace(records[-1], ""), valid.replace(records[-1], records[0]),
                               valid.replace(summary, failure + "\n" + summary),
                               valid.replace(summary, summary.replace(str(count), str(count + 1)))):
                    with self.assertRaises(SystemExit):
                        quality.check_units(suite, output)
                if suite == "node":
                    for output in (valid.replace(f"# tests {count}", "# tests 21"), valid.replace("test_9", "test_1"),
                                   valid.replace("test_9", "test_9 # SKIP"), valid.replace("test_1", "test_1 # TODO later"),
                                   valid.replace("ok 9 - ", "ok 1 - ")):
                        with self.assertRaises(SystemExit):
                            quality.check_units(suite, output)
                if suite == "python":
                    quality.check_units(suite, valid.replace(") ... ok", ")\nSample docstring ... ok"))

    def test_rejects_duplicates_and_retries(self):
        def fixture(listing):
            specs = []
            for index in range(12):
                tests = []
                for worker in range(3):
                    result = {"status": "passed", "retry": 0, "workerIndex": worker, "errors": [],
                              "startTime": f"2026-01-01T00:0{worker}:{index:02d}.000Z"}
                    tests.append({"projectId": "", "expectedStatus": "passed", "status": "skipped" if listing else "expected",
                                  "results": [] if listing else [result]})
                specs.append({"id": str(index), "file": "session.spec.js", "tests": tests})
            return {"stats": {"expected": 0 if listing else 36, "skipped": 36 if listing else 0, "unexpected": 0, "flaky": 0},
                    "errors": [], "suites": [{"specs": specs}], "config": {"forbidOnly": True,
                    "projects": [{"id": "", "repeatEach": 3}], "metadata": {"baseURL": "http://127.0.0.1:4173"}}}

        plan, report = fixture(True), fixture(False)
        with redirect_stdout(io.StringIO()):
            quality.check_browser("session", report, plan)
            with self.assertRaises(SystemExit):
                quality.check_browser("session", report, report)
            for key, value in (("forbidOnly", False), ("metadata", {"baseURL": "https://localhost:19443"})):
                altered = deepcopy(report)
                altered["config"][key] = value
                with self.assertRaises(SystemExit):
                    quality.check_browser("session", altered, plan)
            for key, value in (("id", "unlisted"), ("file", "audio.spec.js")):
                altered = deepcopy(report)
                altered["suites"][0]["specs"][0][key] = value
                with self.assertRaises(SystemExit):
                    quality.check_browser("session", altered, plan)
            for key, value in (("retry", 1), ("retry", False), ("workerIndex", -1), ("startTime", ""),
                               ("startTime", "not a time"), ("startTime", "2026-02-29T17:41:00.000Z"),
                               ("errors", [{"message": "late failure"}]), ("error", {"message": "failure"})):
                altered = deepcopy(report)
                altered["suites"][0]["specs"][0]["tests"][0]["results"][0][key] = value
                with self.assertRaises(SystemExit):
                    quality.check_browser("session", altered, plan)
            altered = deepcopy(report)
            specs = altered["suites"][0]["specs"]
            specs[1]["tests"] = deepcopy(specs[0]["tests"])
            with self.assertRaises(SystemExit):
                quality.check_browser("session", altered, plan)
            for original in (report, plan):
                for issue in ("duplicate spec", "missing run", "wrong repeats", "copied result"):
                    altered = deepcopy(original)
                    specs = altered["suites"][0]["specs"]
                    tests = specs[0]["tests"]
                    if issue == "duplicate spec":
                        specs[-1] = specs[0]
                    elif issue == "missing run":
                        tests.pop()
                    elif issue == "wrong repeats":
                        altered["config"]["projects"][0]["repeatEach"] = 2
                    else:
                        tests[-1] = report["suites"][0]["specs"][0]["tests"][0]
                    pair = (altered, plan) if original is report else (report, altered)
                    with self.subTest(issue=issue, plan=original is plan), self.assertRaises(SystemExit):
                        quality.check_browser("session", *pair)

    def test_release_needs_a_readable_entry_and_clean_scripts(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "assets").mkdir()
            (root / "app.html").write_text('<script type="module" src="/assets/app-release.js"></script>')
            entry = root / "assets" / "app-release.js"
            with redirect_stdout(io.StringIO()):
                with self.assertRaises(SystemExit):
                    quality.check_assets(root)
                entry.write_bytes(b"")
                with self.assertRaises(SystemExit):
                    quality.check_assets(root)
                entry.write_bytes(b"start()")
                quality.check_assets(root)
                entry.write_bytes(b"a" * (150 * 1024))
                with self.assertRaises(SystemExit):
                    quality.check_assets(root)
                entry.write_bytes(b"start()")
                page = root / "app.html"
                markup = page.read_text()
                for invalid in (f"<!--{markup}-->", markup.replace("module", "text/plain"),
                                markup.replace("src=", "data-src="), f"<template>{markup}</template>",
                                markup + '<link rel="preload" as="style" href="/assets/missing.css">'):
                    page.write_text(invalid)
                    with self.subTest(invalid=invalid), self.assertRaises(SystemExit):
                        quality.check_assets(root)
                page.write_text(markup.replace('"', "'"))
                quality.check_assets(root)
                entry.write_bytes(b'import("./missing-chunk.js")')
                with self.assertRaises(SystemExit):
                    quality.check_assets(root)
                entry.write_bytes(b"start()")
                (root / "assets" / "lazy.js").write_bytes(b"window.__mimiimDebug")
                with self.assertRaises(SystemExit):
                    quality.check_assets(root)

    def test_release_checks_the_bytes_served_by_caddy(self):
        def compress(data):
            return subprocess.check_output(["node", "-e", "process.stdout.write(require('node:zlib').brotliCompressSync(require('node:fs').readFileSync(0)))"], input=data)

        with TemporaryDirectory() as temporary, redirect_stdout(io.StringIO()):
            root = Path(temporary)
            (root / "assets").mkdir()
            entry = root / "app.html"
            entry.write_text('<script type="module" src="/assets/app-test.js"></script>'
                             '<link rel="stylesheet" href="/assets/app-test.css">')
            script, style = root / "assets/app-test.js", root / "assets/app-test.css"
            script.write_text("start()")
            style.write_text("body{color:black}")
            with self.assertRaises(SystemExit):
                quality.check_assets(root, compressed=True)
            for file in (entry, script, style):
                data = file.read_bytes()
                Path(str(file) + ".br").write_bytes(compress(data))
                Path(str(file) + ".gz").write_bytes(gzip.compress(data))
            quality.check_assets(root, compressed=True)
            packed = Path(str(style) + ".br")
            packed.write_bytes(compress(b"body{}"))
            with self.assertRaises(SystemExit):
                quality.check_assets(root, compressed=True)
            data = Random(42).randbytes(58 * 1024)
            style.write_bytes(data)
            packed.write_bytes(compress(data))
            Path(str(style) + ".gz").write_bytes(gzip.compress(data))
            with self.assertRaisesRegex(SystemExit, "54 KiB"):
                quality.check_assets(root, compressed=True)

    def test_rejects_incomplete_or_unbalanced_counters(self):
        values = {name: 0 for name in ("active_rooms", "active_connections", "pending_auth_connections",
                                       "connections_rejected_total", "rate_limited_total",
                                       "server_full_rejections_total", "signals_dropped_total")}
        values.update(rooms_created_total=1, rooms_dissolved_total=1, joins_total=1, signals_relayed_total=1)
        output = "".join(f"mimiim_{name} {value}\n" for name, value in values.items())
        with redirect_stdout(io.StringIO()):
            quality.check_cleanup(output)
            startup = output.replace(" 1", " 0")
            self.assertEqual(quality.check_cleanup(startup, baseline=True), 0)
            for invalid in (output, startup + "mimiim_prior_run_total 1"):
                with self.assertRaises(SystemExit):
                    quality.check_cleanup(invalid, baseline=True)
            with self.assertRaises(SystemExit):
                quality.check_cleanup(startup)
            with self.assertRaises(SystemExit):
                quality.check_cleanup(output.replace("rooms_created_total 1", "rooms_created_total 2"))
            for extra in ("mimiim_active_rooms -1", "mimiim_joins_total NaN", "mimiim_active_rooms 0 "):
                with self.subTest(extra=extra), self.assertRaises(SystemExit):
                    quality.check_cleanup(output + extra)
            for line in output.splitlines():
                changed = line[:-1] + ("0" if line.endswith("1") else "1")
                for invalid in (output.replace(line, ""), output.replace(line, changed), output + line):
                    with self.assertRaises(SystemExit):
                        quality.check_cleanup(invalid)


if __name__ == "__main__":
    unittest.main()
