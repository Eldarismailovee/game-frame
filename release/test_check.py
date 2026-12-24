"""Run with python3 -B -m unittest discover -s release."""
import unittest
from copy import deepcopy
from uuid import uuid4

from check import ROOT, read, validate


def cases():
    _, example = read(ROOT.parent / "examples/storyboard.json")
    _, contract = read(ROOT / "contract.json")
    for key, (lo, hi) in contract["limits"].items():
        for n in (lo - 1, lo, hi, hi + 1):
            doc = deepcopy(example)
            if key == "scenes":
                doc[key] = [dict(example[key][0], id=str(uuid4())) for _ in range(n)]
            elif key == "script":
                doc[key] = "🎬" * n
            else:
                doc["scenes"][0][key] = n if key == "durationSec" else "🎬" * n
            yield doc, lo <= n <= hi
    for key, value in (("durationSec", True), ("description", "  "),
                       ("id", example["scenes"][1]["id"]), ("id", "bad")):
        doc = deepcopy(example)
        doc["scenes"][0][key] = value
        yield doc, False


class TestContract(unittest.TestCase):
    def setUp(self):
        _, self.bundle = read(ROOT / "storyboard-v1.json")
        _, self.doc = read(ROOT.parent / "examples/storyboard.json")
        _, self.contract = read(ROOT / "contract.json")

    def test_limits(self):
        for doc, valid in cases():
            with self.subTest(valid=valid):
                if valid:
                    validate(self.bundle, doc, self.contract)
                else:
                    with self.assertRaises(ValueError):
                        validate(self.bundle, doc, self.contract)

    def test_errors(self):
        for path in ("schemaVersion", "generate.instructions", "regenerate.text.format.schema"):
            bundle = deepcopy(self.bundle)
            obj = bundle
            *parents, key = path.split(".")
            for parent in parents:
                obj = obj[parent]
            del obj[key]
            with self.assertRaisesRegex(ValueError, path):
                validate(bundle, self.doc, self.contract)

    def test_chat_format(self):
        spec = self.bundle["generate"]
        spec["response_format"] = spec.pop("text")["format"]
        with self.assertRaisesRegex(ValueError, "Chat Completions"):
            validate(self.bundle, self.doc, self.contract)

    def test_schema_drift(self):
        self.bundle["regenerate"]["text"]["format"]["schema"]["properties"]["durationSec"]["minimum"] = True
        with self.assertRaisesRegex(ValueError, "durationSec.minimum"):
            validate(self.bundle, self.doc, self.contract)


if __name__ == "__main__":
    import json
    print(json.dumps(list(cases())))
