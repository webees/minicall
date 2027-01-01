from contextlib import redirect_stdout
import io
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
import verify


class VerificationTest(unittest.TestCase):
    def test_every_measurement_can_block_a_pass(self):
        self.assertEqual(len(verify.GATES), 10)
        complete = dict(files=len(dict(verify.source.sources())), identicalPackages=2, unchanged=1, fmt=1, clippy=1, rust=32,
                        node=10, python=16, compose=3, health=1, https=1, webScripts=1, imageScripts=1,
                        licenses=4, preview=10, phone=20, session=12, repeatedSessions=36, call=17,
                        cleanStart=1, chromiumRooms=1, roomsReleased=2, audio=14, inbox=3, chromium=66, webkitMinFrames=3,
                        teardown=1)
        self.assertEqual(set(complete), {key for gate in verify.GATES.values() for key in gate})
        self.assertEqual(sum(verify.scores(complete).values()), 100)
        self.assertEqual(sum(verify.scores({}).values()), 0)
        for key in ("files", "compose", "identicalPackages", "health", "licenses", "unchanged", "chromium",
                    "chromiumRooms", "roomsReleased",
                    "phone", "session", "repeatedSessions", "call", "audio", "inbox"):
            with self.subTest(excess=key):
                self.assertLess(sum(verify.scores({**complete, key: complete[key] + 1}).values()), 100)
        expanded = {**complete, "session": 13, "repeatedSessions": 39, "chromium": 67,
                    "chromiumRooms": 29, "roomsReleased": 30}
        self.assertEqual(sum(verify.scores(expanded).values()), 100)
        for key, minimum in complete.items():
            with self.subTest(key=key):
                incomplete = complete.copy()
                del incomplete[key]
                self.assertLess(sum(verify.scores(incomplete).values()), 100)
                for value in (minimum - 1, True, "false", None, -1):
                    self.assertLess(sum(verify.scores({**complete, key: value}).values()), 100)

    def test_webkit_requires_observed_media_and_cleanup(self):
        result = dict(browser="webkit", decryptedFrames=[3, 4], senderEnabled=[True, False, True],
                      releasedTracks=[1, 1], dialPages=2, outputConnected=True)
        self.assertEqual(verify.check_webkit(result), 3)
        for key in result:
            with self.subTest(missing=key), self.assertRaises(SystemExit):
                verify.check_webkit({name: value for name, value in result.items() if name != key})
        for key, values in {
            "browser": ["chromium"], "decryptedFrames": [[], [3], [2, 7], [7, False]],
            "senderEnabled": [[1, 0, 1], [True, True, True]], "releasedTracks": [[1, 0], [True, 1]],
            "outputConnected": [False, 1], "dialPages": [1, 2.0],
        }.items():
            for value in values:
                with self.subTest(key=key, value=value), self.assertRaises(SystemExit):
                    verify.check_webkit({**result, key: value})

    def test_webkit_job_must_match_the_candidate_and_close_one_room(self):
        counters = {name: 0 for name in ("active_rooms", "active_connections", "pending_auth_connections",
                                         "connections_rejected_total", "rate_limited_total",
                                         "server_full_rejections_total", "signals_dropped_total",
                                         "rooms_created_total", "rooms_dissolved_total", "joins_total",
                                         "signals_relayed_total")}

        def metrics(rooms):
            values = dict(counters, rooms_created_total=rooms, rooms_dissolved_total=rooms,
                          joins_total=rooms, signals_relayed_total=rooms * 5)
            return "\n".join(f"mimiim_{name} {value}" for name, value in values.items())

        expected = dict(revision="commit", run="current", source="files")
        media = dict(browser="webkit", decryptedFrames=[4, 5], senderEnabled=[True, False, True],
                     releasedTracks=[1, 1], dialPages=2, outputConnected=True)
        evidence = dict(candidate=expected, media=media, start=metrics(0), end=metrics(1))
        with redirect_stdout(io.StringIO()):
            self.assertEqual(verify.check_webkit_job(evidence, expected), (4, 1))
            for invalid in ([dict(evidence, candidate={**expected, key: "different"}) for key in expected] +
                            [dict(evidence, start=metrics(1)), dict(evidence, media={}),
                             dict(evidence, end=metrics(0)), dict(evidence, end=metrics(2))]):
                with self.assertRaises(SystemExit):
                    verify.check_webkit_job(invalid, expected)

    def test_a_failing_command_cannot_pass_by_printing_success(self):
        with self.assertRaises(subprocess.CalledProcessError):
            verify.run([sys.executable, "-c", "print('all passed'); raise SystemExit(2)"], Path.cwd())

    def test_compose_cannot_inherit_live_configuration(self):
        injected = dict(COMPOSE_FILE="other.yml", COMPOSE_PROJECT_NAME="other", CADDY_VOLUMES_EXTERNAL="true",
                        MINICALL_TEST_PORT="443", VITE_ENABLE_TEST_HOOKS="1", DIAGNOSTIC_TEST_PASS="other",
                        TURN_HOST="other", PLAYWRIGHT_JSON_OUTPUT_FILE="old.json", HTTPS_PORT="443")
        self.assertEqual(verify.clean_env({**injected, "PATH": "test"}), {"PATH": "test"})

    def test_unrelated_changes_do_not_match_the_tested_candidate(self):
        with TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            file = root / "data"
            file.write_bytes(b"original")
            files = {"data": b"original"}
            verify.check_tree(root, files)
            file.write_bytes(b"changed")
            with self.assertRaises(SystemExit):
                verify.check_tree(root, files)
            file.unlink()
            with self.assertRaises(SystemExit):
                verify.check_tree(root, files)
