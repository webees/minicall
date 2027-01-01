"""Check the public source tree and optionally create a reproducible source zip."""

import argparse
import base64
import hashlib
import posixpath
import re
import stat
import subprocess
from html.parser import HTMLParser
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
FILES = """
LICENSE
.dockerignore .editorconfig .env.example .gitattributes .gitignore
.github/ISSUE_TEMPLATE/bug.md .github/dependabot.yml .github/pull_request_template.md
.github/workflows/ci.yml
docker-compose.proxy.yml docker-compose.yml
api/Dockerfile.dockerignore api/Cargo.lock api/Cargo.toml api/Dockerfile api/src/main.rs api/src/tests.rs
deploy/diagnostic-auth.py deploy/nginx.conf.example deploy/turnserver.conf
web/Dockerfile.dockerignore web/Caddyfile web/Caddyfile.proxy web/Dockerfile web/app.html web/common.caddy
web/package-lock.json web/package.json web/vite.config.js
web/public/apple-touch-icon.png web/public/manifest.en.webmanifest web/public/manifest.webmanifest
web/public/phone-192.png web/public/phone-512.png web/public/phone-maskable.png web/public/phone.svg
web/src/App.vue web/src/main.js web/src/style.css
web/src/call/session.js web/src/call/signaling.js
web/src/diagnostics/Diagnostics.vue web/src/diagnostics/ReportInbox.vue
web/src/diagnostics/audioProbe.js web/src/diagnostics/callStats.js
web/src/diagnostics/environment.js web/src/diagnostics/index.js web/src/diagnostics/reportLink.js
web/src/diagnostics/i18n.js web/src/diagnostics/track.js
web/src/phone/CallPresence.vue web/src/phone/PhoneHome.vue web/src/phone/book.js
web/src/phone/device.js web/src/phone/line.js
web/src/rtc/e2ee-worker.js web/src/rtc/e2ee.js web/src/rtc/microphone.js web/src/rtc/playback.js
web/src/shared/Avatar.vue web/src/shared/CallIcons.vue web/src/shared/i18n.js
tests/compose.smoke.yml tests/package-lock.json tests/package.json tests/playwright.config.js
tests/e2e/audio.spec.js tests/e2e/call.spec.js tests/e2e/inbox.spec.js tests/e2e/phone.spec.js
tests/e2e/session.spec.js tests/e2e/webkit.mjs
tests/unit/e2ee.test.mjs tests/unit/setup_test.py tests/unit/quality_test.py
tests/unit/source_test.py tests/unit/verify_test.py
tools/quality.py tools/source.py tools/verify.py
""".split()
GUIDES = """
README docs/README docs/DEPLOYMENT docs/DIAGNOSTICS docs/SECURITY docs/ARCHITECTURE
docs/ADR docs/CONTRIBUTING docs/CODE_OF_CONDUCT docs/QUALITY docs/RELEASE_CHECKLIST
""".split()


def public_files():
    files = set(FILES)
    for guide in GUIDES:
        files.update((f"{guide}.md", f"{guide}.zh-CN.md"))
    if (ROOT / "NOTICE").is_file():
        files.add("NOTICE")
    return files


def sources():
    files = public_files()
    for name in sorted(files):
        path = ROOT / name
        if not path.is_file() or path.resolve() != path or path.is_symlink():
            raise SystemExit(f"Missing or linked source file: {name}")
        data = path.read_bytes()
        if path.suffix == ".md":
            body = data.decode()
            if not name.startswith(".github/"):
                peer = path.name.replace(".zh-CN.md", ".md") if name.endswith(".zh-CN.md") else f"{path.stem}.zh-CN.md"
                if f"]({peer})" not in body:
                    raise SystemExit(f"Missing translation link in {name}")
            for link in re.findall(r"\]\(([^)]+)\)", body):
                if link.startswith(("https://", "#")):
                    continue
                target = posixpath.join(posixpath.dirname(name), link.split("#")[0])
                if posixpath.normpath(target) not in files:
                    raise SystemExit(f"Unpublished link in {name}: {link}")
        yield name, data


class LoadingStyle(HTMLParser):
    def __init__(self):
        super().__init__()
        self.styles = []
        self.in_style = False

    def handle_starttag(self, tag, attrs):
        if tag == "style":
            self.in_style = True
            self.styles.append("")

    def handle_data(self, data):
        if self.in_style:
            self.styles[-1] += data

    def handle_endtag(self, tag):
        if tag == "style":
            self.in_style = False


def check_styles(html_bytes, caddyfile_bytes):
    page = LoadingStyle()
    page.feed(html_bytes.decode())
    page.close()
    if page.in_style or len(page.styles) != 1 or not page.styles[0].strip():
        raise SystemExit("Expected one inline loading style")
    digest = base64.b64encode(hashlib.sha256(page.styles[0].encode()).digest())
    pattern = rb'^[ \t]*Content-Security-Policy[ \t]+"([^"\r\n]+)"[ \t]*(?:#.*)?$'
    policies = re.findall(pattern, caddyfile_bytes, re.I | re.M)
    if len(policies) != 1:
        raise SystemExit("Expected one Content-Security-Policy in web/common.caddy")
    directives = (rule.split() for rule in policies[0].split(b";"))
    styles = [parts for parts in directives if parts and parts[0].lower() in (b"style-src", b"style-src-elem")]
    token = b"'sha256-" + digest + b"'"
    if len(styles) != 1 or styles[0][0].lower() != b"style-src" or token not in styles[0][1:]:
        raise SystemExit("Loading style hash mismatch in web/common.caddy style-src")


def check_archive(output, files):
    expected = {f"minicall/{name}": data for name, data in files.items()}
    with ZipFile(output) as archive:
        entries = archive.infolist()
        if len(entries) != len(expected) or set(archive.namelist()) != expected.keys():
            raise SystemExit("ZIP entries differ from the public source list")
        for entry in entries:
            if not stat.S_ISREG(entry.external_attr >> 16) or archive.read(entry) != expected[entry.filename]:
                raise SystemExit(f"ZIP file differs from source: {entry.filename}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--zip", action="store_true", help="Create dist/minicall-source.zip")
    parser.add_argument("--check-tracked", action="store_true", help="Match Git's working tree including untracked, non-ignored files")
    args = parser.parse_args()
    files = dict(sources())
    if args.check_tracked:
        command = ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"]
        paths = subprocess.check_output(command, cwd=ROOT).decode().split("\0")
        candidates = {path for path in paths if path and ((ROOT / path).exists() or (ROOT / path).is_symlink())}
        difference = files.keys() ^ candidates
        if difference:
            raise SystemExit(f"Source list differs from Git: {sorted(difference)}")
    check_styles(files["web/app.html"], files["web/common.caddy"])
    print(f"Checked {len(files)} source files")
    if not args.zip:
        return
    output = ROOT / "dist" / "minicall-source.zip"
    output.parent.mkdir(exist_ok=True)
    if output.parent.is_symlink() or output.is_symlink():
        raise SystemExit("Refusing linked output")
    with ZipFile(output, "w") as archive:
        for name, data in files.items():
            entry = ZipInfo(f"minicall/{name}")
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, data, compress_type=ZIP_DEFLATED)
    check_archive(output, files)
    print(hashlib.sha256(output.read_bytes()).hexdigest(), output.name)


if __name__ == "__main__":
    main()
