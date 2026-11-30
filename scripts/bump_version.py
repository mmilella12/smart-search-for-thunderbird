#!/usr/bin/env python3
"""Write a new version into manifest.json, only if it is higher than the current one.

Usage: python3 scripts/bump_version.py 0.2.0
Exits with an error (and changes nothing) if the version is invalid or not higher.
"""
import json
import re
import sys
from pathlib import Path

MANIFEST = Path(__file__).resolve().parent.parent / "manifest.json"
# Add-on version format: 1 to 4 numbers separated by dots, no leading zeros.
VERSION_FORMAT = re.compile(r"(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){0,3}")


def parse(version: str) -> list[int]:
    parts = [int(p) for p in version.split(".")]
    return parts + [0] * (4 - len(parts))


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("Usage: bump_version.py NEW_VERSION")
    new = sys.argv[1]
    if not VERSION_FORMAT.fullmatch(new):
        sys.exit(f"Invalid version '{new}': use numbers separated by dots, e.g. 0.2.0")

    text = MANIFEST.read_text()
    current = json.loads(text)["version"]
    if parse(new) <= parse(current):
        sys.exit(f"Version {new} is not higher than the current version {current} in manifest.json")

    # Replace only the value of the top-level "version" key, keeping the file's formatting.
    updated, count = re.subn(r'("version"\s*:\s*)"[^"]*"', rf'\g<1>"{new}"', text, count=1)
    if count != 1 or json.loads(updated)["version"] != new:
        sys.exit("Could not update the version in manifest.json")
    MANIFEST.write_text(updated)
    print(f"manifest.json: {current} -> {new}")


if __name__ == "__main__":
    main()
