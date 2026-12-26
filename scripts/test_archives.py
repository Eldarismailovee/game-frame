import hashlib
import io
import runpy
import stat
import unittest
import warnings
from pathlib import Path
from zipfile import ZipFile, ZipInfo

policy = runpy.run_path(str(Path(__file__).with_name("check-archives.py")))
verify = policy["verify"]


class Archives(unittest.TestCase):
    def check(self, entries):
        data = io.BytesIO()
        with warnings.catch_warnings(), ZipFile(data, "w") as out:
            warnings.simplefilter("ignore", UserWarning)
            for name, value in entries:
                out.writestr(name, value)
        verify(data.getvalue(), {"README.md": hashlib.sha256(b"ok").digest()})

    def test_template(self):
        policy["verify_template"](b"NODE_ENV=production\nPORT=3000\nSESSION_SECRET=")
        with self.assertRaisesRegex(ValueError, "private-path"):
            policy["verify_template"](b"SESSION_SECRET=filled")

    def test_valid(self):
        self.check([("README.md", b"ok")])

    def test_invalid(self):
        link = ZipInfo("README.md")
        link.external_attr = stat.S_IFLNK << 16
        valid = ("README.md", b"ok")
        for category, entries in [
            ("content", [("README.md", b"changed")]),
            ("extra", [valid, ("extra.txt", b"x")]),
            ("missing", []),
            ("duplicate", [valid, valid]),
            ("unsafe-entry", [(link, b"ok")]),
            ("size-limit", [("README.md", bytes(4194305))]),
            *[("unsafe-path", [(name, b"x")]) for name in
              ("../file", "a/../file", "/file", "C:/file", "a\\file")],
        ]:
            with self.subTest(category=category), self.assertRaisesRegex(ValueError, category):
                self.check(entries)
