import base64
import hashlib
import io
from pathlib import Path
import sys
import unittest
import warnings
from zipfile import ZipFile, ZipInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import source


def archive(entries):
    data = io.BytesIO()
    with ZipFile(data, "w") as bundle, warnings.catch_warnings():
        warnings.filterwarnings("ignore", "Duplicate name:", UserWarning)
        for name, value, mode in entries:
            entry = ZipInfo(name)
            entry.external_attr = mode << 16
            bundle.writestr(entry, value)
    return data


class SourceTest(unittest.TestCase):
    def test_archive_matches_exact_source_files_and_bytes(self):
        files = {"web/main.js": b"app", "LICENSE": b"text"}
        script = ("minicall/web/main.js", b"app", 0o100644)
        notice = ("minicall/LICENSE", b"text", 0o100644)
        source.check_archive(archive([script, notice]), files)
        for entries in ([script], [script, notice, script], [script, notice, ("other", b"", 0o100644)],
                        [script, (notice[0], b"text\n", 0o100644)], [script, (notice[0], notice[1], 0o120777)]):
            with self.subTest(entries=entries), self.assertRaises(SystemExit):
                source.check_archive(archive(entries), files)

    def test_loading_style_needs_its_own_active_csp_directive(self):
        css = b"\nbody { margin: 0 }\n"
        html = b"<style>" + css + b"</style>"
        token = b"'sha256-" + base64.b64encode(hashlib.sha256(css).digest()) + b"'"
        policy = b'Content-Security-Policy "default-src \'none\'; style-src \'self\' ' + token + b'"'
        source.check_styles(html, b"header {\n    " + policy + b"\n}")
        for page, config in ((html, b"# " + policy), (html, policy.replace(b"style-src", b"script-src")),
                             (html, policy.replace(b"style-src", b"style-src-elem")),
                             (html, policy.replace(b"style-src", b"style-src 'self'; style-src")),
                             (html.replace(css, css.strip()), policy), (b"<!--" + html + b"-->", policy),
                             (html + b'<style media="print">p{margin:0}</style>', policy)):
            with self.subTest(page=page, config=config), self.assertRaises(SystemExit):
                source.check_styles(page, config)


if __name__ == "__main__":
    unittest.main()
