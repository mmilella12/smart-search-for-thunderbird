#!/usr/bin/env python3
"""Build the .xpi packages and the matching updates.json into dist/.

Usage: python3 scripts/build.py --repo OWNER/NAME
- smart-search-<version>.xpi: for the GitHub Release. Its manifest has
  update_url, so Thunderbird updates it from updates.json, whose update_link
  points to the Release asset created by .github/workflows/release.yml.
- smart-search-<version>-atn.xpi: to upload to addons.thunderbird.net, which
  refuses update_url (it updates the add-ons itself). The same files, with the
  manifest without update_url.
"""
import argparse
import copy
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
PACKAGE_NAME = "smart-search"
# Files and folders that go inside the .xpi (paths relative to the repo root).
# jtest/thunderbird/run.sh reads this list too.
CONTENTS = ["manifest.json", "background.html", "background.js", "lib", "search", "options", "icons"]


def build_xpi(xpi_path: Path, manifest_text: str) -> None:
    """Zips CONTENTS, with manifest_text as manifest.json (the two packages differ only there)."""
    with zipfile.ZipFile(xpi_path, "w", zipfile.ZIP_DEFLATED) as xpi:
        xpi.writestr("manifest.json", manifest_text)
        for entry in CONTENTS:
            if entry == "manifest.json":
                continue
            path = ROOT / entry
            files = [path] if path.is_file() else sorted(p for p in path.rglob("*") if p.is_file())
            for file in files:
                xpi.write(file, file.relative_to(ROOT).as_posix())


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True, help="GitHub repository, e.g. owner/name")
    args = parser.parse_args()

    manifest_text = (ROOT / "manifest.json").read_text(encoding="utf-8")
    manifest = json.loads(manifest_text)
    gecko = manifest["browser_specific_settings"]["gecko"]
    version = manifest["version"]
    xpi_name = f"{PACKAGE_NAME}-{version}.xpi"
    atn_xpi_name = f"{PACKAGE_NAME}-{version}-atn.xpi"

    atn_manifest = copy.deepcopy(manifest)
    del atn_manifest["browser_specific_settings"]["gecko"]["update_url"]

    DIST.mkdir(exist_ok=True)
    build_xpi(DIST / xpi_name, manifest_text)
    build_xpi(DIST / atn_xpi_name, json.dumps(atn_manifest, indent=2, ensure_ascii=False) + "\n")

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
    print(f"Built dist/{xpi_name}, dist/{atn_xpi_name} (for addons.thunderbird.net) and dist/updates.json (version {version})")


if __name__ == "__main__":
    main()
