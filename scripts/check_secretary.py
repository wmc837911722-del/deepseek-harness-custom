"""Fingerprint a private Secretary deployment without importing it or reading any chats."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys

PUBLIC = Path(__file__).resolve().parents[1] / "dsh-secretary"
VERSION = 2
ENGINE = "dsh-tools.exe" if os.name == "nt" else "dsh-tools"
RUNTIME = ("rust_core.py", ENGINE)
FILES = ("secretary.py", "wechat.py", "media_preview.py", "video_preview.py",
         "video_source.py", "image-preview.swift", "video-preview.swift", *RUNTIME)
MISSING = "missing"


def snapshot(directory, *, allow_legacy=False):
    result = {}
    for name in FILES:
        file = directory / name
        if file.is_symlink():
            raise ValueError(f"Expected a regular file for {name}")
        if allow_legacy and name in RUNTIME and not file.exists():
            result[name] = MISSING
            continue
        if not file.is_file():
            raise ValueError(f"Expected a regular file for {name}")
        if name == ENGINE and os.name != "nt" and not os.access(file, os.X_OK):
            raise ValueError(f"Missing execute permission for {name}")
        with file.open("rb") as stream:
            result[name] = hashlib.file_digest(stream, "sha256").hexdigest()
    return result


def read_manifest(path):
    manifest = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict) or manifest.get("version") != VERSION:
        raise ValueError(
            f"Expected a version {VERSION} manifest. Older baselines do not cover both Rust runtime files. "
            "Review the deployment and use --record with a new filename."
        )
    for label in ("private", "public"):
        files = manifest.get(label)
        if not isinstance(files, dict) or set(files) != set(FILES):
            raise ValueError(f"Invalid {label} file list for this platform. Review and record a new baseline.")
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("deployment", type=Path)
    output = parser.add_mutually_exclusive_group(required=True)
    output.add_argument("--record", type=Path, help="create a private digest manifest outside this checkout")
    output.add_argument("--check", type=Path, help="compare the deployment to an existing private manifest")
    args = parser.parse_args()
    if args.record and args.record.resolve().is_relative_to(PUBLIC.parent):
        parser.error("Keep local deployment information outside the public repository.")
    try:
        expected = read_manifest(args.check) if args.check else None
        private = snapshot(args.deployment, allow_legacy=True)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    try:
        public = snapshot(PUBLIC)
    except (OSError, ValueError) as error:
        parser.error(f"{error}. Build the public runtime with python3 scripts/build_rust.py tools.")

    missing = [name for name in RUNTIME if private[name] == MISSING]
    if missing:
        reason = "Missing private runtime files: " + ", ".join(missing)
        if args.check:
            raise SystemExit(reason + ". Deploy the matching Rust runtime before checking this installation.")
        print("Warning:", reason + ". This legacy snapshot cannot verify a current installation.", file=sys.stderr)
    if args.record:
        try:
            with args.record.open("x", encoding="utf-8") as stream:
                json.dump({"version": VERSION, "private": private, "public": public}, stream, indent=2)
                stream.write("\n")
        except FileExistsError:
            parser.error("The manifest already exists. Use --record with a new filename.")
    else:
        for label, files in (("private", private), ("public", public)):
            changes = [name for name in FILES if expected[label][name] != files[name]]
            if changes:
                raise SystemExit(f"Changed {label} files: " + ", ".join(changes))
    print("Private variants:", ", ".join(name for name in FILES if private[name] != public[name]) or "none")


if __name__ == "__main__":
    main()
