"""Regression checks for package version updates without invoking npm."""
import json
import io
from pathlib import Path
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

import _package_extension as pack
import package_all


class PackageVersionTests(unittest.TestCase):
    def test_unified_packaging_rolls_back_all_versions_and_outputs(self):
        with tempfile.TemporaryDirectory(prefix="yt-package-all-") as directory:
            root = Path(directory)
            packages = (( "alpha", None), ("beta", None))
            originals = {}
            for name, _ in packages:
                source = root / name
                source.mkdir()
                manifest = source / "package.json"
                manifest.write_text(json.dumps({"name": name, "version": "1.0.0"}), encoding="utf-8")
                originals[name] = manifest.read_bytes()

            calls = []

            def fake_main(name, files, prune, version):
                calls.append((name, version))
                pack.write_version(str(root / name / "package.json"), version)
                target = root / "dist" / (name + "-" + version + ".vsix")
                target.parent.mkdir(exist_ok=True)
                target.write_bytes(b"artifact")
                return 1 if name == "beta" else 0

            with patch.object(pack, "ROOT", str(root)), patch.object(package_all, "PACKAGES", packages), \
                    patch.object(pack, "_package_main", side_effect=fake_main), redirect_stderr(io.StringIO()), redirect_stdout(io.StringIO()):
                with self.assertRaises(SystemExit):
                    package_all.run("1.0.1")
            self.assertEqual(calls, [("alpha", "1.0.1"), ("beta", "1.0.1")])
            for name, _ in packages:
                self.assertEqual((root / name / "package.json").read_bytes(), originals[name])
                self.assertFalse((root / "dist" / (name + "-1.0.1.vsix")).exists())

    def check_pack(self, exit_code, produce_vsix):
        with tempfile.TemporaryDirectory(prefix="yt-package-test-") as directory:
            root = Path(directory)
            source = root / "test-extension"
            source.mkdir()
            manifest = source / "package.json"
            manifest.write_text(json.dumps({"name": "test-extension", "version": "1.2.3"}), encoding="utf-8")
            (source / "README.md").write_text("Test extension\n", encoding="utf-8")

            def invoke(command, cwd, **kwargs):
                self.assertIn("--prefer-offline", command)
                self.assertEqual(kwargs.get("timeout"), 180)
                staged = json.loads((Path(cwd) / "package.json").read_text(encoding="utf-8"))
                self.assertEqual(staged["version"], "1.2.4")
                self.assertEqual(json.loads(manifest.read_text(encoding="utf-8"))["version"], "1.2.3")
                if produce_vsix:
                    Path(command[-1]).write_bytes(b"test artifact")
                return SimpleNamespace(returncode=exit_code)

            with patch.object(pack, "ROOT", str(root)), patch.object(pack.subprocess, "run", side_effect=invoke):
                with redirect_stderr(io.StringIO()):
                    result = pack.main("test-extension", ())
            succeeded = exit_code == 0 and produce_vsix
            self.assertEqual(result, 0 if succeeded else (exit_code or 1))
            self.assertEqual(json.loads(manifest.read_text(encoding="utf-8"))["version"], "1.2.4" if succeeded else "1.2.3")

    def test_failed_package_preserves_version(self):
        self.check_pack(1, False)

    def test_success_updates_version(self):
        self.check_pack(0, True)

    def test_missing_artifact_preserves_version(self):
        self.check_pack(0, False)

    def test_load_shared_copies_are_identical(self):
        root = Path(__file__).resolve().parent
        texts = [
            (root / name / "src" / "load_shared.js").read_bytes().replace(b"\r\n", b"\n")
            for name in ("yt-native", "yt-code", "yt-keil", "yt-gitmodules")
        ]
        for text in texts[1:]:
            self.assertEqual(texts[0], text)

    def test_package_lock_serializes_concurrent_callers(self):
        events = []
        guard = threading.Lock()

        def worker(name):
            with pack.package_lock():
                with guard:
                    events.append((name, "start", time.monotonic()))
                time.sleep(0.05)
                with guard:
                    events.append((name, "end", time.monotonic()))

        threads = [threading.Thread(target=worker, args=(name,)) for name in ("A", "B")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        events.sort(key=lambda item: item[2])
        self.assertEqual(events[0][0], events[1][0])
        self.assertEqual([item[1] for item in events[:2]], ["start", "end"])

    def test_stage_keeps_source_and_copies_shared_closure(self):
        with tempfile.TemporaryDirectory(prefix="yt-package-shared-") as directory:
            root = Path(directory)
            source = root / "yt-demo"
            (source / "src").mkdir(parents=True)
            (root / "shared").mkdir()
            (source / "package.json").write_text(
                json.dumps({"name": "yt-demo", "version": "0.0.1"}),
                encoding="utf-8",
            )
            (source / "README.md").write_text("demo\n", encoding="utf-8")
            src_js = "const loadShared = require('./load_shared');\nconst settings = loadShared('alpha');\n"
            (source / "src" / "main.js").write_text(src_js, encoding="utf-8", newline="\n")
            (source / "src" / "load_shared.js").write_text("module.exports = function loadShared() {};\n", encoding="utf-8", newline="\n")
            (root / "shared" / "alpha.js").write_text("require('./beta');\n", encoding="utf-8", newline="\n")
            (root / "shared" / "beta.js").write_text("'use strict';\n", encoding="utf-8", newline="\n")

            def invoke(command, cwd, **kwargs):
                staged = Path(cwd)
                self.assertEqual((staged / "src" / "main.js").read_text(encoding="utf-8"), src_js)
                self.assertTrue((staged / "src" / "shared" / "alpha.js").is_file())
                self.assertTrue((staged / "src" / "shared" / "beta.js").is_file())
                Path(command[-1]).write_bytes(b"test artifact")
                return SimpleNamespace(returncode=0)

            with patch.object(pack, "ROOT", str(root)), patch.object(pack.subprocess, "run", side_effect=invoke):
                result = pack.main("yt-demo", ("main.js", "load_shared.js"))
            self.assertEqual(result, 0)

    def test_direct_shared_require_fails_before_pack(self):
        with tempfile.TemporaryDirectory(prefix="yt-package-forbid-") as directory:
            root = Path(directory)
            source = root / "yt-demo"
            (source / "src").mkdir(parents=True)
            (source / "package.json").write_text(
                json.dumps({"name": "yt-demo", "version": "0.0.1"}),
                encoding="utf-8",
            )
            (source / "README.md").write_text("demo\n", encoding="utf-8")
            (source / "src" / "main.js").write_text("require('../../shared/alpha');\n", encoding="utf-8", newline="\n")
            with patch.object(pack, "ROOT", str(root)), patch.object(pack.subprocess, "run") as run:
                with self.assertRaises(SystemExit):
                    pack.main("yt-demo", ("main.js",))
            run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
