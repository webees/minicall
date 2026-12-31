import hashlib
import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


class SetupTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.secrets = self.root / ".secrets"
        self.environment = self.root / ".env"
        (self.root / ".env.example").write_text("TURN_HOST=localhost\n")
        self.addCleanup(os.umask, os.umask(0o077))

    def initialize(self, *answers):
        main = runpy.run_path(str(ROOT / "deploy/diagnostic-auth.py"))["main"]
        with patch.dict(main.__globals__, ROOT=self.root, SECRETS=self.secrets), \
                patch("sys.argv", ["diagnostic-auth.py", "--init"]), \
                patch("getpass.getpass", side_effect=answers):
            main()

    def test_mismatch_leaves_no_credentials(self):
        with self.assertRaises(SystemExit):
            self.initialize("first", "second")
        self.assertFalse(self.secrets.exists())
        self.assertFalse(self.environment.exists())

    def test_unicode_passcode_limit_counts_code_points(self):
        boundary = "📞" * 128
        for invalid in ("", boundary + "a"):
            with self.assertRaises(SystemExit):
                self.initialize(invalid, invalid)
            self.assertFalse(self.secrets.exists())
        self.initialize(boundary, boundary)
        self.assertTrue((self.secrets / "diagnostic_auth").is_file())

    def test_init_preserves_existing_settings_and_secrets(self):
        self.initialize("local test", "local test")
        auth = self.secrets / "diagnostic_auth"
        turn = self.secrets / "turn_secret"
        salt, verifier = auth.read_text().strip().split(":")
        expected = hashlib.pbkdf2_hmac("sha256", b"local test", bytes.fromhex(salt), 600000)
        self.assertEqual(verifier, expected.hex())
        self.assertEqual(len(bytes.fromhex(turn.read_text())), 32)
        self.assertEqual(self.secrets.stat().st_mode & 0o777, 0o700)
        self.environment.write_text("TURN_HOST=custom\n")
        originals = {path: path.read_bytes() for path in (auth, turn, self.environment)}
        self.initialize()
        for path, data in originals.items():
            self.assertEqual(path.read_bytes(), data)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
