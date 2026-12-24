"""Offline Responses API contract checks. No network or third-party dependencies."""
import hashlib
import json
from pathlib import Path
from uuid import UUID

ROOT = Path(__file__).resolve().parent


def check(condition, path, reason):
    if not condition:
        raise ValueError(f"{path}: {reason}")


def read(path):
    try:
        raw = path.read_bytes()
        return raw, json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"{path.name}: {exc}") from None


def field(obj, key, path, kind=dict):
    check(isinstance(obj, dict), path, "ожидался объект")
    name = f"{path}.{key}"
    check(key in obj, name, "отсутствует обязательное поле")
    value = obj[key]
    check(isinstance(value, kind), name, f"ожидался тип {kind.__name__}")
    return value


def integer(value):
    return isinstance(value, int) and not isinstance(value, bool)
    

def within(value, bounds, path):
    low, high = bounds
    check(integer(value) and low <= value <= high, path,
          f"ожидалось целое число в диапазоне {low}–{high}")


def match(actual, expected, path):
    """Compare JSON structurally, keeping booleans distinct from numbers."""
    check(type(actual) is type(expected), path, "неверный тип")
    if isinstance(expected, dict):
        for key, value in expected.items():
            check(key in actual, f"{path}.{key}", "отсутствует обязательное поле")
            match(actual[key], value, f"{path}.{key}")
        check(actual.keys() == expected.keys(), path, "лишние поля")
    elif isinstance(expected, list):
        check(len(actual) == len(expected), path, "неверная длина массива")
        for i, value in enumerate(expected):
            match(actual[i], value, f"{path}[{i}]")
    else:
        check(actual == expected, path, f"ожидалось {expected!r}")


def object_schema(properties):
    return {"type": "object", "properties": properties,
            "required": list(properties), "additionalProperties": False}


# Контракт: версии и допустимые диапазоны.
def validate_contract(contract):
    for key in ("promptVersion", "schemaVersion"):
        version = field(contract, key, "contract", str)
        check(version, f"contract.{key}", "пустая версия")

    limits = field(contract, "limits", "contract")
    for key in ("scenes", "durationSec", "description", "imagePrompt", "script"):
        pair = field(limits, key, "contract.limits", list)
        path = f"contract.limits.{key}"
        check(len(pair) == 2, path, "ожидались две границы")
        check(integer(pair[0]) and integer(pair[1]), path, "границы должны быть целыми")
        check(0 < pair[0] <= pair[1], path, "ожидалось 0 < минимум ≤ максимум")


# Responses API: схемы генерации и замены сцены.
def response_schemas(limits):
    low, high = limits["durationSec"]
    scene = object_schema({
        "description": {"type": "string"},
        "durationSec": {"type": "integer", "minimum": low, "maximum": high},
        "imagePrompt": {"type": "string"},
    })
    low, high = limits["scenes"]
    board = object_schema({
        "scenes": {"type": "array", "items": scene, "minItems": low, "maxItems": high}
    })
    return {"generate": board, "regenerate": scene}


def validate_bundle(bundle, contract):
    for key in ("promptVersion", "schemaVersion"):
        expected = contract[key]
        check(field(bundle, key, "bundle", str) == expected,
              f"bundle.{key}", f"ожидалась версия {expected}")

    for op, schema in response_schemas(contract["limits"]).items():
        spec = field(bundle, op, "bundle")
        check("response_format" not in spec and "messages" not in spec, op,
              "формат Chat Completions несовместим с Responses API (text.format)")
        instructions = field(spec, "instructions", op, str)
        check(instructions.strip(), f"{op}.instructions", "пустая инструкция")
        text = field(spec, "text", op)
        fmt = field(text, "format", f"{op}.text")
        match(fmt, {"type": "json_schema", "name": f"storyboard_{op}_v1",
                    "strict": True, "schema": schema}, f"{op}.text.format")


# Сохранённый пример: поля карточек и уникальность UUID.
def validate_scene(item, path, limits):
    value = field(item, "id", path, str)
    try:
        uid = UUID(value)
    except ValueError:
        raise ValueError(f"{path}.id: ожидался UUIDv4") from None
    check(uid.version == 4 and str(uid) == value.lower(), f"{path}.id", "ожидался UUIDv4")

    for key in ("description", "imagePrompt"):
        value = field(item, key, path, str)
        within(len(value.strip()), limits[key], f"{path}.{key}.length")
    duration = field(item, "durationSec", path, int)
    within(duration, limits["durationSec"], f"{path}.durationSec")
    check(set(item.keys()) == {"id", "description", "durationSec", "imagePrompt"},
          path, "лишние поля")
    return uid


def validate_example(example, contract):
    limits = contract["limits"]
    revision = field(example, "revision", "example", int)
    script = field(example, "script", "example", str)
    scenes = field(example, "scenes", "example", list)
    check(set(example.keys()) == {"revision", "script", "scenes"}, "example", "лишние поля")
    check(integer(revision) and revision >= 0, "example.revision", "ожидалось целое число ≥ 0")
    within(len(script.strip()), limits["script"], "example.script.length")
    within(len(scenes), limits["scenes"], "example.scenes.length")

    seen = set()
    for i, item in enumerate(scenes):
        path = f"example.scenes[{i}]"
        uid = validate_scene(item, path, limits)
        check(uid not in seen, f"{path}.id", "повтор UUID")
        seen.add(uid)


# Общий запуск для тестов и командной строки.
def validate(bundle, example, contract):
    validate_contract(contract)
    validate_bundle(bundle, contract)
    validate_example(example, contract)


def main():
    raw, bundle = read(ROOT / "storyboard-v1.json")
    _, example = read(ROOT.parent / "examples/storyboard.json")
    _, contract = read(ROOT / "contract.json")
    validate(bundle, example, contract)
    print(f"OK prompt={bundle['promptVersion']} schema={bundle['schemaVersion']} "
          f"sha256={hashlib.sha256(raw).hexdigest()}")


if __name__ == "__main__":
    try:
        main()
    except ValueError as exc:
        raise SystemExit(f"Ошибка проверки: {exc}") from None
