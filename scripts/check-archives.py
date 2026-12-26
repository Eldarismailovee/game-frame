"""Verify committed distributions, or rebuild them from a local Git tree."""
import argparse
import hashlib
import io
import re
import stat
import subprocess
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

DOCS = {"README.md", "AGENTS.md"}
DOC_PATH = re.compile(r"(deploy/RUNBOOK\.md|deploy/(backup-and-verify|cloudflare-firewall)\.sh|\.env\.prod\.example|docs/[\w.-]+\.md|examples/[\w.-]+\.(txt|json)|release/[\w.-]+\.(py|json|mts))")
APP = DOCS | {".gitignore", ".npmrc", "package.json", "package-lock.json", "tsconfig.json",
              "preview.sh", "start.sh", "eslint.config.mjs"}
APP_PATH = re.compile(r"(Dockerfile|\.dockerignore|docker-compose\.prod\.yml|deploy/Caddyfile|src/config/env\.ts|(src|tests)/[\w.-]+\.(ts|tsx|css|sql|mts)|reports/[\w.-]+\.(sql|json))")
MANIFESTS = {
    "storyboard-docs.zip": (DOCS, [DOC_PATH]),
    "storyboard-mvp.zip": (APP, [DOC_PATH, APP_PATH]),
}
MAX_FILE, MAX_TOTAL = 4 << 20, 24 << 20


class PolicyError(ValueError):
    pass


def reject(reason, name=""):
    safe = re.sub(r"[^a-zA-Z0-9._/-]", "_", name)[:120]
    raise PolicyError(f"{reason} {safe}")


def git(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL)


def verify_template(data):
    # Allow only empty settings and the public defaults in the root template.
    for line in data.decode().splitlines():
        if not line or line.startswith("#"):
            continue
        if line not in {"NODE_ENV=production", "PORT=3000", "DB_POOL_MAX=15"} and not re.fullmatch(r"[A-Z_]+=", line):
            reject("private-path")


def tree(rev):
    files = {}
    for entry in git("ls-tree", "-rz", "--long", rev).split(b"\0"):
        if not entry:
            continue
        meta, path = entry.split(b"\t", 1)
        mode, _, oid, size = meta.decode().split()
        name = path.decode()
        if mode not in ("100644", "100755"):
            reject("non-regular", name)
        if name == ".env.prod.example":
            verify_template(blob((oid, int(size)), 4096))
        elif re.search(r"(^|/)(\.preview|\.env(?:\..*)?|id_(rsa|ed25519|ecdsa)|[^/]+\.(key|pem|p12|pfx|dump|backup|pgdump)(?:\.(gz|bz2|xz|zip|zst))?|[^/]*(?:dump|backup)[^/]*\.sql(?:\.(gz|bz2|xz|zip|zst))?)(/|$)", name, re.I):
            reject("private-path")
        if name.endswith(("~", "#", ".swp", ".tmp")) or "/.~lock." in "/" + name:
            reject("temporary", name)
        files[name] = (oid, int(size))
    return files


def blob(entry, limit):
    oid, size = entry
    if size > limit:
        reject("size-limit")
    return git("cat-file", "blob", oid)


def verify(data, expected):
    seen = set()
    total = 0
    with ZipFile(io.BytesIO(data)) as archive:
        for info in archive.infolist():
            name = info.orig_filename
            if name in seen:
                reject("duplicate", name)
            seen.add(name)
            if (name != info.filename or "\\" in name or re.match("[A-Za-z]:", name)
                    or any(part in ("", ".", "..") for part in name.split("/"))):
                reject("unsafe-path", name)
            if (info.flag_bits & 1 or info.compress_type not in (ZIP_DEFLATED, ZIP_STORED)
                    or stat.S_IFMT(info.external_attr >> 16) not in (0, stat.S_IFREG)):
                reject("unsafe-entry", name)
            if name not in expected:
                reject("extra", name)
            if info.file_size > MAX_FILE or total + info.file_size > MAX_TOTAL:
                reject("size-limit", name)
            digest = hashlib.sha256()
            with archive.open(info) as stream:
                while chunk := stream.read(65536):
                    total += len(chunk)
                    if total > MAX_TOTAL:
                        reject("size-limit", name)
                    digest.update(chunk)
            if digest.digest() != expected[name]:
                reject("content", name)
    if missing := expected.keys() - seen:
        reject("missing", min(missing))


def check(rev, build):
    files = tree(rev)
    for archive, (required, patterns) in MANIFESTS.items():
        if missing := required - files.keys():
            reject("missing-source", min(missing))
        names = sorted(name for name in files if name in required or
                       any(p.fullmatch(name) for p in patterns))
        if sum(files[n][1] for n in names) > MAX_TOTAL:
            reject("size-limit")
        sources = {name: blob(files[name], MAX_FILE) for name in names}
        if build:
            with ZipFile(archive, "w") as out:
                for name, data in sources.items():
                    out.writestr(ZipInfo(name), data, compress_type=ZIP_DEFLATED)
            data = Path(archive).read_bytes()
        else:
            if archive not in files:
                reject("missing-archive", archive)
            data = blob(files[archive], MAX_TOTAL)
        verify(data, {n: hashlib.sha256(b).digest() for n, b in sources.items()})
        print(archive, "OK", len(names))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("rev", nargs="?", default="HEAD")
    parser.add_argument("--build", action="store_true")
    args = parser.parse_args()
    try:
        check(args.rev, args.build)
    except PolicyError as exc:
        sys.exit(str(exc))
    except Exception:
        sys.exit("invalid-archive-or-tree")
