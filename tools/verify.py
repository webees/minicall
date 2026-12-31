"""Verify a fresh Minicall source package. No previous test outputs are inputs."""

import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import quality
import source
from quality import require

ROOT = source.ROOT
DIST = ROOT / "dist"
ARCHIVE = DIST / "minicall-source.zip"
PYTHON = [sys.executable, "-B"]
GATES = {
    "source": {"files": len(source.public_files()), "identicalPackages": 2, "unchanged": 1},
    "api": {"fmt": 1, "clippy": 1, "rust": 32},
    "client": {"node": 10, "python": 14},
    "configuration": {"compose": 3, "health": 1, "https": 1},
    "distribution": {"webScripts": 1, "imageScripts": 1, "licenses": 4},
    "interface": {"preview": 9, "phone": 18},
    "sessions": {"session": 12, "repeatedSessions": 36},
    "calls": {"call": 17, "cleanStart": 1, "chromiumRooms": 1, "roomsReleased": 2},
    "audio": {"audio": 14, "inbox": 3},
    "browsers": {"chromium": sum(quality.MINIMUM["full"].values()), "webkitMinFrames": 3, "teardown": 1},
}
EXACT = {"files", "identicalPackages", "unchanged", "fmt", "clippy", "compose", "health", "https",
         "licenses", "cleanStart", "teardown"}


def scores(measures):
    def matches(key, minimum):
        value = measures.get(key)
        return type(value) is int and (value == minimum if key in EXACT else value >= minimum)

    points = {gate: 10 if limits and all(matches(*item) for item in limits.items()) else 0
              for gate, limits in GATES.items()}
    if points["sessions"] and measures["repeatedSessions"] != 3 * measures["session"]:
        points["sessions"] = 0
    if points["calls"] and measures["roomsReleased"] != measures["chromiumRooms"] + 1:
        points["calls"] = 0
    counts = [measures.get(name) for name in quality.MINIMUM["full"]]
    if not all(type(count) is int for count in counts) or measures.get("chromium") != sum(counts):
        points["browsers"] = 0
    return points


def clean_env(environment):
    prefixes = ("COMPOSE_", "MINICALL_", "CADDY_", "TURN_", "VITE_", "DIAGNOSTIC_", "PLAYWRIGHT_JSON_")
    exclude = {"SITE_ADDRESS", "DEFAULT_SNI", "PROXY_BIND", "HSTS_MAX_AGE", "HTTP_PORT", "HTTPS_PORT"}
    return {key: value for key, value in environment.items() if key not in exclude and not key.startswith(prefixes)}


def run(command, cwd, *, env=None, data=None, stderr=False):
    result = subprocess.run(command, cwd=cwd, env=env if env is not None else clean_env(os.environ),
                            input=data, text=True, capture_output=True, check=True, start_new_session=data is not None)
    return result.stderr if stderr else result.stdout


def check_webkit(result):
    def pair(key, minimum):
        values = result.get(key)
        require(isinstance(values, list) and len(values) == 2 and
                all(type(value) is int and value >= minimum for value in values), f"WebKit: invalid {key}")
        return min(values)

    require(result.get("browser") == "webkit" and result.get("outputConnected") is True,
            "WebKit: missing audio output")
    states = result.get("senderEnabled")
    require(states == [True, False, True] and all(type(state) is bool for state in states),
            "WebKit: sender did not mute and recover")
    require(type(result.get("dialPages")) is int and result["dialPages"] == 2, "WebKit: call still open")
    pair("releasedTracks", 1)
    return pair("decryptedFrames", 3)


def check_tree(root, files):
    for name, data in files.items():
        path = root / name
        require(path.is_file() and path.resolve() == path and path.read_bytes() == data,
                f"Source changed during verification: {name}")


def package(root, measures):
    print("Checking the public source package", flush=True)
    files = dict(source.sources())
    command = PYTHON + ["tools/source.py", "--check-tracked", "--zip"]
    run(command, ROOT)
    first = ARCHIVE.read_bytes()
    run(command, ROOT)
    require(first == ARCHIVE.read_bytes(), "Source packages differ")
    source.check_archive(ARCHIVE, files)
    with ZipFile(ARCHIVE) as archive:
        archive.extractall(root.parent)
    check_tree(root, files)
    run(PYTHON + ["tools/source.py"], root)
    measures.update(files=len(files), identicalPackages=2)
    return files, hashlib.sha256(first).hexdigest()


def units(root, measures):
    print("Checking Rust, Node and Python", flush=True)
    api = root / "api"
    run(["cargo", "fmt", "--check"], api)
    measures["fmt"] = 1
    measures["rust"] = quality.check_units("rust", run(["cargo", "test", "--locked"], api))
    run(["cargo", "clippy", "--locked", "--all-targets", "--", "-D", "warnings"], api)
    measures["clippy"] = 1
    for directory in ("web", "tests"):
        run(["npm", "ci", "--no-audit", "--no-fund", "--prefer-offline"], root / directory)
    node = ["node", "--test", "--test-reporter=tap", *sorted((root / "tests/unit").glob("*.test.mjs"))]
    measures["node"] = quality.check_units("node", run(node, root / "tests"))
    python = PYTHON + ["-m", "unittest", "discover", "-v", "-s", "tests/unit", "-p", "*_test.py"]
    measures["python"] = quality.check_units("python", run(python, root, stderr=True))


def release(root, project, measures):
    print("Building and inspecting release assets", flush=True)
    run(["npm", "run", "build"], root / "web")
    image = project + "-release"
    exported = root.parent / "release"
    run(["docker", "build", "-f", "web/Dockerfile", "-t", image, "."], root)
    try:
        container = run(["docker", "create", "--network", "none", image], root).strip()
        try:
            run(["docker", "cp", f"{container}:/srv", exported], root)
        finally:
            run(["docker", "rm", container], root)
    finally:
        run(["docker", "image", "rm", image], root)
    for key, folder in (("webScripts", root / "web/dist"), ("imageScripts", exported)):
        source.check_styles((folder / "app.html").read_bytes(), (root / "web/common.caddy").read_bytes())
        measures[key] = quality.check_assets(folder)


def browser(suite, command, root, env=None):
    print(f"Checking {suite} plan and actual runs", flush=True)
    command = command + ["--reporter=json"]
    plan = json.loads(run(command + ["--list"], root, env=env))
    report = json.loads(run(command, root, env=env))
    counts = quality.check_browser(suite, report, plan)
    return counts, report["stats"]["expected"]


def preview(root, measures):
    npm = ["npm", "--silent", "run"]
    _, measures["preview"] = browser("ui", npm + ["test:ui", "--"], root / "tests")
    _, measures["repeatedSessions"] = browser("session", npm + ["test:session", "--", "--repeat-each=3"], root / "tests")


def integration(root, project, measures):
    print(f"Starting isolated services for {project}", flush=True)
    compose = ["docker", "compose", "-p", project, "-f", "docker-compose.yml"]
    for overlay in ([], ["-f", "docker-compose.proxy.yml"], ["-f", "tests/compose.smoke.yml", "--profile", "test"]):
        run(compose + overlay + ["--env-file", ".env.example", "config", "--quiet"], root)
        measures["compose"] = measures.get("compose", 0) + 1
    passcode = secrets.token_hex(24)
    run(PYTHON + ["deploy/diagnostic-auth.py", "--init"], root, data=(passcode + "\n") * 2)
    if sys.platform == "linux":
        for name in ("diagnostic_auth", "turn_secret"):
            (root / ".secrets" / name).chmod(0o444)
    env = dict(clean_env(os.environ), MINICALL_TEST_PORT="19443", VITE_ENABLE_TEST_HOOKS="1")
    compose += ["-f", "tests/compose.smoke.yml"]

    def service(*args):
        return run(compose + list(args), root, env=env)

    def fetch(path):
        return service("exec", "-T", "web", "wget", "-qO-", "-T", "5", "-t", "4", "http://api:8080/" + path)

    try:
        service("up", "-d", "--build", "--wait", "--wait-timeout", "90")
        require(fetch("healthz").strip() == "ok", "Health check failed")
        measures["health"] = 1
        page = run(["curl", "-kfSs", "--noproxy", "*", "--retry", "6", "--retry-all-errors", "--max-time", "5",
                    "--retry-max-time", "30", "https://localhost:19443/"], root)
        entry = service("exec", "-T", "web", "cat", "/srv/app.html")
        require("/assets/app-" in entry and page == entry, "HTTPS response differs from the running web image")
        measures["https"] = 1
        licenses = [root / "web/dist/LICENSE", root.parent / "release/LICENSE"]
        for name, path in (("api", "/app/LICENSE"), ("web", "/srv/LICENSE")):
            target = root.parent / (name + "-license")
            service("cp", name + ":" + path, str(target))
            licenses.append(target)
        original = (root / "LICENSE").read_bytes()
        require(original.strip() and all(path.read_bytes() == original for path in licenses), "License mismatch")
        measures["licenses"] = len(licenses)
        quality.check_cleanup(fetch("metrics"), baseline=True)
        measures["cleanStart"] = 1
        chromium = compose + ["run", "--rm", "-T", "--no-deps", "-e", "DIAGNOSTIC_TEST_PASS", "chromium"]
        cases, measures["chromium"] = browser("full", chromium, root, dict(env, DIAGNOSTIC_TEST_PASS=passcode))
        for name in quality.MINIMUM["full"]:
            measures[name] = cases[name + ".spec.js"]
        measures["chromiumRooms"] = quality.check_cleanup(fetch("metrics"))
        print("Checking WebKit media and hangup", flush=True)
        webkit = run(["node", "e2e/webkit.mjs"], root / "tests", env=env)
        measures["webkitMinFrames"] = check_webkit(json.loads(webkit))
        measures["roomsReleased"] = quality.check_cleanup(fetch("metrics"))
    finally:
        service("down", "--volumes", "--rmi", "local")
    measures["teardown"] = 1


def save(path, status, digest, measures):
    gates = scores(measures)
    result = dict(status=status, sha256=digest, measurements=measures, gates=gates, score=sum(gates.values()))
    path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    return result["score"]


def main():
    report = DIST / "quality.json"
    require(not DIST.is_symlink() and not report.is_symlink(), "Refusing linked report path")
    DIST.mkdir(exist_ok=True)
    measures = {}
    digest = None
    save(report, "running", digest, measures)
    try:
        with TemporaryDirectory(prefix="minicall-verify-", dir=DIST) as directory:
            root = Path(directory) / "minicall"
            project = "minicall-qa-" + secrets.token_hex(5)
            files, digest = package(root, measures)
            units(root, measures)
            release(root, project, measures)
            preview(root, measures)
            integration(root, project, measures)
            check_tree(root, files)
            run(PYTHON + ["tools/source.py", "--check-tracked"], ROOT)
            check_tree(ROOT, files)
            require(hashlib.sha256(ARCHIVE.read_bytes()).hexdigest() == digest, "Source package changed")
        measures["unchanged"] = 1
        require(sum(scores(measures).values()) == 100, "Incomplete measurements")
    except BaseException:
        total = save(report, "failed", digest, measures)
        print(f"Verification failed. {total}/100. See dist/quality.json.", file=sys.stderr)
        raise
    total = save(report, "passed", digest, measures)
    print(f"Verified {digest} · {total}/100 · dist/quality.json")


if __name__ == "__main__":
    main()
