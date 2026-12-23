# -*- coding: utf-8 -*-
"""Build all four VSIX files with one version bump and one package lock."""
import argparse
import json
import os
from pathlib import Path
import sys

import _package_extension as pack
import package_yt_code


PACKAGES = (
    ("yt-native", None),
    ("yt-code", package_yt_code.prune_node_modules),
    ("yt-keil", None),
    ("yt-gitmodules", None),
)


def target_versions(explicit=None):
    out = {}
    for name, _prune in PACKAGES:
        manifest = Path(pack.ROOT) / name / "package.json"
        meta = json.loads(manifest.read_text(encoding="utf-8"))
        out[name] = explicit or pack.bump_patch(meta.get("version") or "0.0.0")
    return out


def run(version=None):
    versions = target_versions(version)
    manifests = {name: Path(pack.ROOT) / name / "package.json" for name, _prune in PACKAGES}
    originals = {name: path.read_bytes() for name, path in manifests.items()}
    dist = Path(pack.ROOT) / "dist"
    outputs = {name: dist / (name + "-" + versions[name] + ".vsix") for name, _prune in PACKAGES}
    old_outputs = {name: (path.read_bytes() if path.is_file() else None) for name, path in outputs.items()}
    results = {}
    with pack.package_lock():
        try:
            for name, prune in PACKAGES:
                code = pack._package_main(name, None, prune, versions[name])
                if code != 0:
                    raise SystemExit(code)
                results[name] = str(outputs[name])
        except BaseException:
            for name, path in manifests.items():
                path.write_bytes(originals[name])
            for name, path in outputs.items():
                old = old_outputs[name]
                if old is None:
                    try:
                        path.unlink()
                    except FileNotFoundError:
                        pass
                else:
                    path.write_bytes(old)
            raise
    print(json.dumps({"ok": True, "versions": versions, "vsix": results}, ensure_ascii=False))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", help="显式指定四包共同版本；省略时各包在当前版本上增加 patch")
    args = parser.parse_args(argv)
    return run(args.version)


if __name__ == "__main__":
    raise SystemExit(main())
