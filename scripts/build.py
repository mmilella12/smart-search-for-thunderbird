#!/usr/bin/env python3
"""Build the .xpi package and the matching updates.json into dist/.

Usage: python3 scripts/build.py --repo OWNER/NAME
The update_link in updates.json points to the GitHub Release asset
created by .github/workflows/release.yml.
"""
import argparse
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
PACKAGE_NAME = "smart-search"
# Files and folders that go inside the .xpi (paths relative to the repo root).
CONTENTS = ["manifest.json", "background.html", "background.js", "lib", "search", "options"]


def build_xpi(xpi_path: Path) -> None:
    with zipfile.ZipFile(xpi_path, "w", zipfile.ZIP_DEFLATED) as xpi:
        for entry in CONTENTS:
            path = ROOT / entry
            files = [path] if path.is_file() else sorted(p for p in path.rglob("*") if p.is_file())
            for file in files:
                xpi.write(file, file.relative_to(ROOT).as_posix())


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True, help="GitHub repository, e.g. owner/name")
    args = parser.parse_args()

    manifest = json.loads((ROOT / "manifest.json").read_text())
    gecko = manifest["browser_specific_settings"]["gecko"]
    version = manifest["version"]
    xpi_name = f"{PACKAGE_NAME}-{version}.xpi"

    DIST.mkdir(exist_ok=True)
    build_xpi(DIST / xpi_name)

    updates = {
        "addons": {
            gecko["id"]: {
                "updates": [
                    {
                        "version": version,
                        "update_link": f"https://github.com/{args.repo}/releases/download/v{version}/{xpi_name}",
                        "applications": {"gecko": {"strict_min_version": gecko["strict_min_version"]}},
                    }
                ]
            }
        }
    }
    (DIST / "updates.json").write_text(json.dumps(updates, indent=2) + "\n")
    print(f"Built dist/{xpi_name} and dist/updates.json (version {version})")


if __name__ == "__main__":
    main()
