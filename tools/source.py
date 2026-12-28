"""Check the public source tree and optionally create a reproducible source zip."""

import argparse
import base64
import hashlib
import posixpath
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
FILES = """
LICENSE
.editorconfig .env.example .gitattributes .gitignore
.github/ISSUE_TEMPLATE/bug.md .github/dependabot.yml .github/pull_request_template.md
.github/workflows/ci.yml
docker-compose.proxy.yml docker-compose.yml
api/.dockerignore api/Cargo.lock api/Cargo.toml api/Dockerfile api/src/main.rs api/src/tests.rs
deploy/diagnostic-auth.py deploy/nginx.conf.example deploy/turnserver.conf
web/.dockerignore web/Caddyfile web/Caddyfile.proxy web/Dockerfile web/app.html web/common.caddy
web/package-lock.json web/package.json web/vite.config.js
web/public/apple-touch-icon.png web/public/manifest.en.webmanifest web/public/manifest.webmanifest
web/public/phone-192.png web/public/phone-512.png web/public/phone-maskable.png web/public/phone.svg
web/src/App.vue web/src/main.js web/src/style.css
web/src/diagnostics/Diagnostics.vue web/src/diagnostics/ReportInbox.vue
web/src/diagnostics/audioProbe.js web/src/diagnostics/callStats.js
web/src/diagnostics/environment.js web/src/diagnostics/index.js web/src/diagnostics/reportLink.js
web/src/phone/CallPresence.vue web/src/phone/PhoneHome.vue web/src/phone/book.js
web/src/phone/device.js web/src/phone/line.js
web/src/rtc/e2ee-worker.js web/src/rtc/e2ee.js web/src/rtc/microphone.js web/src/rtc/playback.js
web/src/shared/Avatar.vue web/src/shared/CallIcons.vue web/src/shared/i18n.js
tests/package-lock.json tests/package.json tests/playwright.config.js
tests/e2e/audio.spec.js tests/e2e/call.spec.js tests/e2e/inbox.spec.js tests/e2e/phone.spec.js
tests/e2e/webkit.mjs
tests/unit/e2ee.test.mjs tests/unit/setup_test.py
tools/source.py
""".split()
GUIDES = """
README docs/README docs/DEPLOYMENT docs/DIAGNOSTICS docs/SECURITY docs/ARCHITECTURE
docs/ADR docs/CONTRIBUTING docs/CODE_OF_CONDUCT docs/RELEASE_CHECKLIST
""".split()


def sources():
    files = set(FILES)
    for guide in GUIDES:
        files.update((f"{guide}.md", f"{guide}.zh-CN.md"))
    if (ROOT / "NOTICE").is_file():
        files.add("NOTICE")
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--zip", action="store_true", help="Create dist/minicall-source.zip")
    files = dict(sources())
    style = re.search(rb"<style>(.*?)</style>", files["web/app.html"], re.S)
    if style is None:
        raise SystemExit("Missing inline loading styles")
    digest = base64.b64encode(hashlib.sha256(style[1]).digest())
    if b"'sha256-" + digest + b"'" not in files["web/common.caddy"]:
        raise SystemExit("Loading style hash mismatch in web/common.caddy")
    print(f"Checked {len(files)} source files")
    if not parser.parse_args().zip:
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
    print(hashlib.sha256(output.read_bytes()).hexdigest(), output.name)


if __name__ == "__main__":
    main()
