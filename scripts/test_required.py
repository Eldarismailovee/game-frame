"""Run the workflow's actual final shell step for each dependency outcome."""
from pathlib import Path
import subprocess
import textwrap
import unittest


class Required(unittest.TestCase):
    def test_matrix(self):
        workflow = Path(".github/workflows/ci.yml").read_text()
        job = workflow.split("\n  required:\n", 1)[1]
        jobs = ["policy", "quality", "integration", "browser"]
        self.assertIn("needs: [" + ", ".join(jobs) + "]", job)
        self.assertIn("if: ${{ always() }}", job)
        script = textwrap.dedent(job.split("run: |\n", 1)[1])
        env = {name.upper(): "success" for name in jobs}
        subprocess.run(["bash", "-eo", "pipefail", "-c", script], env=env, check=True)
        for name in jobs:
            self.assertIn(name.upper() + ": ${{ needs." + name + ".result }}", job)
            for state in ("failure", "skipped", "cancelled", ""):
                with self.subTest(job=name, state=state):
                    result = subprocess.run(["bash", "-eo", "pipefail", "-c", script],
                                            env={**env, name.upper(): state})
                    self.assertNotEqual(result.returncode, 0)
