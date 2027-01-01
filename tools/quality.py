"""Check suite completeness or post-call counters from standard input."""

import argparse
from collections import Counter
from datetime import datetime
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import subprocess
import sys

MINIMUM = {
    "ui": {"phone": 10},
    "session": {"session": 12},
    "full": {"phone": 20, "session": 12, "call": 17, "audio": 14, "inbox": 3},
}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def check_units(suite, output):
    if suite == "rust":
        minimum, prefix, record = 32, "test result:", r"^test .+ \.\.\. "
        summary = r"^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; 0 filtered out(?:; finished in [\d.]+s)?\s*\Z"
        names = re.findall(r"^test (.+) \.\.\. ok$", output, re.M)
        require(re.findall(r"^running (\d+) tests$", output, re.M) == [str(len(names))], "rust: inconsistent run count")
    elif suite == "node":
        minimum, prefix, record = 10, "# pass ", r"^(?:not )?ok \d+ "
        summary = r"^1\.\.(\d+)\n# tests \1\n# suites 0\n# pass \1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0$"
        records = re.findall(r"^ok (\d+) - (.+)$", output, re.M)
        require(all(int(index) == position for position, (index, _) in enumerate(records, 1)), "node: incorrect TAP order")
        names = [name for _, name in records]
        require(not any(re.search(r"(?:^|\s)#\s*(?:skip|todo)\b", name, re.I) for name in names), "node: skipped or TODO record")
    else:
        minimum, prefix, record = 16, "Ran ", r"^test\w* \([^)\n]+\)"
        summary = r"^Ran (\d+) tests in [\d.]+s\s+OK\s*\Z"
        names = re.findall(rf"({record})(?:\n[^\n]+)? \.\.\. ok$", output, re.M)
    passed = len(names)
    require(len(re.findall(record, output, re.M)) == passed, f"{suite}: non-passing test record")
    require(sum(line.startswith(prefix) for line in output.splitlines()) == 1 and
            re.findall(summary, output, re.M) == [str(passed)], f"{suite}: inconsistent summary")
    require(passed >= minimum and len(set(names)) == passed, f"{suite}: expected {minimum} or more distinct tests")
    print(f"{suite}: {passed} passed")
    return passed


class EntryPage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.inert = 0
        self.entries = []
        self.styles = []

    def handle_starttag(self, tag, attrs):
        if tag in ("template", "noscript", "textarea", "title"):
            self.inert += 1
        if self.inert:
            return
        fields = dict(attrs)
        if tag == "script" and fields.get("type") == "module":
            self.entries.append(fields.get("src"))
        if tag == "link" and (fields.get("rel") == "stylesheet" or fields.get("as") == "style"):
            self.styles.append(fields.get("href"))

    def handle_endtag(self, tag):
        if tag in ("template", "noscript", "textarea", "title") and self.inert:
            self.inert -= 1


def check_compression(root, initial):
    files = [root / "app.html", *sorted(root.glob("assets/*.js")), *sorted(root.glob("assets/*.css"))]
    for path in files:
        for suffix in (".br", ".gz"):
            packed = Path(str(path) + suffix)
            require(packed.is_file() and not packed.is_symlink(), f"Missing compressed asset: {packed.name}")
    decoder = """
        const {readFileSync: read} = require('node:fs');
        const {brotliDecompressSync, gunzipSync} = require('node:zlib');
        for (const path of process.argv.slice(1)) {
            const data = read(path);
            if (!data.equals(brotliDecompressSync(read(path + '.br'))) ||
                !data.equals(gunzipSync(read(path + '.gz')))) process.exit(1);
        }
    """
    result = subprocess.run(["node", "-e", decoder, *files], capture_output=True)
    require(result.returncode == 0, "Compressed resources differ from release files")
    size = sum(Path(str(path) + ".br").stat().st_size for path in initial)
    require(size <= 54 * 1024, f"{root.name}: Brotli payload exceeds 54 KiB ({size} bytes)")
    print(f"{root.name}: {size} initial Brotli bytes")


def check_assets(root, *, compressed=False):
    page = EntryPage()
    page.feed((root / "app.html").read_text(encoding="utf-8"))
    page.close()
    require(len(page.entries) == 1 and re.fullmatch(r"/assets/app-[\w-]+\.js", page.entries[0] or ""),
            "Missing or ambiguous application entry")
    required = {page.entries[0][1:]}
    for href in page.styles:
        require(re.fullmatch(r"/assets/[\w.-]+\.css", href or ""), "Invalid stylesheet reference")
        required.add(href[1:])
    scripts = sorted(root.rglob("*.js"))
    for script in scripts:
        data = script.read_text(encoding="utf-8")
        require(data.strip() and "__mimiimDebug" not in data, f"Empty script or test hook in {script.name}")
        for name in re.findall(r'''["'](?:/?assets/|\./)([\w.-]+\.(?:css|js))["']''', data):
            required.add("assets/" + name)
    for name in required:
        path = root / name
        require(path.is_file() and not path.is_symlink() and path.read_bytes().strip(), f"Missing or empty {name}")
    initial = [root / "app.html", *(root / url[1:] for url in page.entries + page.styles)]
    size = sum(path.stat().st_size for path in initial)
    require(size <= 150 * 1024, f"{root.name}: initial assets exceed 150 KiB ({size} bytes)")
    if compressed:
        require(len(page.styles) == 1, "Expected a single initial stylesheet")
        check_compression(root, initial)
    print(f"{root.name}: {len(scripts)} release scripts checked, {size} initial bytes")
    return len(scripts)


def browser_cases(report, runs, listing):
    projects = report["config"].get("projects", [])
    require(len(projects) == 1 and projects[0].get("repeatEach") == runs, "Incorrect project or repeat count")
    project = projects[0]["id"]
    groups = list(report["suites"])
    seen = set()
    while groups:
        group = groups.pop()
        groups.extend(group.get("suites", []))
        for spec in group["specs"]:
            name = spec["file"]
            require(len(spec["tests"]) == runs, f"{name}: expected {runs} runs per test")
            for test in spec["tests"]:
                require(test.get("projectId") == project and test["expectedStatus"] == "passed", f"{name}: wrong project or skipped case")
                results = test["results"]
                if listing:
                    require(test["status"] == "skipped" and results == [], f"{name}: expected an unexecuted test plan")
                    continue
                require(test["status"] == "expected" and len(results) == 1, f"{name}: expected one result")
                result = results[0]
                require(result["status"] == "passed" and type(result["retry"]) is int and result["retry"] == 0
                        and result.get("errors") == [] and not result.get("error"),
                        f"{name}: expected one first-attempt pass")
                worker, started = result.get("workerIndex"), result.get("startTime")
                require(type(worker) is int and worker >= 0 and isinstance(started, str),
                        f"{name}: missing execution evidence")
                try:
                    started = datetime.strptime(started, "%Y-%m-%dT%H:%M:%S.%fZ")
                except ValueError:
                    raise SystemExit(f"{name}: invalid execution time") from None
                require((worker, started) not in seen, f"{name}: duplicate execution")
                seen.add((worker, started))
            yield name, spec["id"], project


def check_browser(suite, report, plan):
    target = "https://localhost:19443" if suite == "full" else "http://127.0.0.1:4173"
    for data in (plan, report):
        config = data["config"]
        require(data["errors"] == [] and config["forbidOnly"] is True and config["metadata"].get("baseURL") == target,
                f"{suite}: wrong environment, focused tests permitted or runner errors")
    runs = 3 if suite == "session" else 1
    planned = list(browser_cases(plan, runs, listing=True))
    cases = list(browser_cases(report, runs, listing=False))
    require(len(set(planned)) == len(planned) and Counter(planned) == Counter(cases),
            f"{suite}: duplicate, missing or unplanned tests")
    files = Counter(filename for filename, _, _ in cases)
    minimum = {f"{name}.spec.js": count for name, count in MINIMUM[suite].items()}
    require(set(minimum) <= set(files) and (suite == "full" or set(files) == set(minimum)), f"{suite}: wrong suites")
    for name, count in minimum.items():
        require(files[name] >= count, f"{name}: expected at least {count} cases")
    total = len(cases) * runs
    for data, expected, skipped in ((plan, 0, total), (report, total, 0)):
        stats = data["stats"]
        counts = [stats[key] for key in ("expected", "skipped", "unexpected", "flaky")]
        require(all(type(count) is int for count in counts) and counts == [expected, skipped, 0, 0],
                f"{suite}: inconsistent test count, failures or skips")
    print(f"{suite}: {total} passed, {runs} run(s) per case")
    return files


def check_cleanup(output, *, baseline=False):
    values = {}
    for line in output.splitlines():
        match = re.fullmatch(r"mimiim_(\w+) ([0-9]+)", line)
        require(match and match[1] not in values, "Malformed or duplicate counter")
        values[match[1]] = int(match[2])
    if baseline:
        require(not any(values.values()), "Expected unused services before browser tests")
    for name in ("active_rooms", "active_connections", "pending_auth_connections", "connections_rejected_total",
                 "rate_limited_total", "server_full_rejections_total", "signals_dropped_total"):
        require(values.get(name) == 0, f"Unexpected or missing counter: {name}")
    for name in ("rooms_created_total", "rooms_dissolved_total", "joins_total", "signals_relayed_total"):
        require(name in values and (values[name] == 0 if baseline else values[name] > 0), f"Invalid {name}")
    created = values["rooms_created_total"]
    require(created == values["rooms_dissolved_total"], "Room totals do not balance")
    print(f"cleanup: {created} rooms released, no active connections or dropped signals")
    return created


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", choices=["rust", "node", "python", *MINIMUM, "cleanup", "assets"])
    parser.add_argument("path", nargs="?", type=Path, help="Test inventory JSON or web build directory")
    args = parser.parse_args()
    if args.suite in MINIMUM or args.suite == "assets":
        if args.path is None:
            parser.error(f"{args.suite} requires a path")
        if args.suite == "assets":
            check_assets(args.path)
        else:
            check_browser(args.suite, json.load(sys.stdin), json.loads(args.path.read_text()))
    elif args.suite == "cleanup":
        check_cleanup(sys.stdin.read())
    else:
        check_units(args.suite, sys.stdin.read())
