import json
import secrets
import subprocess
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

CONFIG = Path(__file__).resolve().parents[1] / ".gitleaks.toml"


class Scanner(unittest.TestCase):
    def test_deleted_and_archived(self):
        marker = "SBCI_" + secrets.token_hex(20)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "tree"
            repo.mkdir()

            def git(*args):
                return subprocess.check_output(["git", *args], cwd=repo, stderr=subprocess.PIPE)

            git("init", "-q", "-b", "main")
            git("config", "user.email", "test@example.invalid")
            git("config", "user.name", "Test")
            git("commit", "--allow-empty", "-qm", "base")
            git("switch", "-qc", "canary")
            path = repo / "example.txt"
            path.write_text(marker)
            git("add", ".")
            git("commit", "-qm", "add")
            path.unlink()
            git("commit", "-qam", "remove")
            with ZipFile(repo / "sample.zip", "w") as archive:
                archive.writestr("example.txt", marker)
            for mode, args in [("git", ["--log-opts=main..HEAD"]), ("dir", ["--max-archive-depth=2"])]:
                with self.subTest(mode=mode):
                    report = root / (mode + ".json")
                    run = subprocess.run(["gitleaks", mode, *args, "--config", str(CONFIG),
                                          "--ignore-gitleaks-allow", "--redact=100", "--verbose",
                                          "--report-path", str(report), "."], cwd=repo, capture_output=True)
                    self.assertEqual(run.returncode, 1)
                    data = report.read_bytes()
                    for output in [run.stdout, run.stderr, data]:
                        self.assertFalse(marker.encode() in output, "unredacted scanner output")
                    findings = json.loads(data)
                    self.assertTrue(any(f["RuleID"] == "storyboard-ci-canary" for f in findings))
