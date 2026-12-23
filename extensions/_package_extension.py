# -*- coding: utf-8 -*-
"""Stage extension sources and write <name>-<version>.vsix next to this script."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager

if os.name == "nt":
    import ctypes
    from ctypes import wintypes

ROOT = os.path.dirname(os.path.abspath(__file__))


LOAD_SHARED_RE = re.compile(r"loadShared\(\s*'([A-Za-z0-9_]+)'\s*\)")
REL_SHARED_RE = re.compile(r"require\(\s*'\./([A-Za-z0-9_]+)'\s*\)")
FORBIDDEN_SHARED_RE = re.compile(r"""require\(\s*['"](?:\.\./\.\./shared|\./shared)/""")


def _pid_alive(pid):
    value = int(pid)
    if value <= 0:
        return False
    if os.name == "nt":
        process_query_limited_information = 0x1000
        still_active = 259
        handle = ctypes.windll.kernel32.OpenProcess(process_query_limited_information, False, value)
        if not handle:
            return False
        code = wintypes.DWORD()
        try:
            return bool(ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code))) and code.value == still_active
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(value, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


@contextmanager
def package_lock():
    lock = os.path.join(tempfile.gettempdir(), "yt-vsce-package.lock")
    deadline = time.time() + 300
    while True:
        try:
            os.mkdir(lock)
            with open(os.path.join(lock, "owner"), "w", encoding="utf-8") as f:
                f.write(str(os.getpid()))
            break
        except FileExistsError:
            owner = os.path.join(lock, "owner")
            try:
                with open(owner, "r", encoding="utf-8") as f:
                    pid = int(f.read().strip())
            except (OSError, ValueError):
                pid = 0
            try:
                age = time.time() - os.path.getmtime(lock)
            except OSError:
                continue
            if (pid and not _pid_alive(pid)) or age > 600 or (not pid and age > 5):
                shutil.rmtree(lock, ignore_errors=True)
                continue
            if time.time() >= deadline:
                raise SystemExit("等待其他 VSIX 打包进程超时: %s" % lock)
            time.sleep(0.2)
    try:
        yield
    finally:
        shutil.rmtree(lock, ignore_errors=True)


def _copy(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copy2(src, dst)


def shared_names_in_source(text):
    return LOAD_SHARED_RE.findall(text)


def assert_no_direct_shared_require(text, label):
    if FORBIDDEN_SHARED_RE.search(text):
        raise SystemExit("src 里不要直接 require shared，用 loadShared: %s" % label)


def close_shared(names):
    pending = list(names)
    seen = []
    seen_set = set()
    while pending:
        name = pending.pop(0)
        if name in seen_set:
            continue
        seen_set.add(name)
        seen.append(name)
        shared = os.path.join(ROOT, "shared", name + ".js")
        if not os.path.isfile(shared):
            raise SystemExit("missing shared/%s.js" % name)
        with open(shared, "r", encoding="utf-8") as f:
            text = f.read()
        for dep in REL_SHARED_RE.findall(text):
            if dep not in seen_set:
                pending.append(dep)
    return seen


def _stage_source(src, dst, shared_needed):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if src.endswith(".js"):
        with open(src, "rb") as f:
            raw = f.read()
        text = raw.decode("utf-8")
        assert_no_direct_shared_require(text, src)
        for name in shared_names_in_source(text):
            shared_needed.add(name)
    shutil.copy2(src, dst)


def bump_patch(version):
    parts = str(version or "0.0.0").split(".")
    while len(parts) < 3:
        parts.append("0")
    try:
        parts[-1] = str(int(parts[-1]) + 1)
    except ValueError:
        parts.append("1")
    return ".".join(parts)


def write_version(pkg_json, new_version):
    with open(pkg_json, "r", encoding="utf-8") as f:
        text = f.read()
    new_text, n = re.subn(
        r'("version"\s*:\s*")([^"]+)(")',
        r"\g<1>" + new_version + r"\g<3>",
        text,
        count=1,
    )
    if n != 1:
        raise SystemExit("cannot bump version in %s" % pkg_json)
    newline = "\r\n" if "\r\n" in text else "\n"
    with open(pkg_json, "w", encoding="utf-8", newline=newline) as f:
        f.write(new_text)


def _package_main(name, files, prune_node_modules=None, release_version=None):
    src = os.path.join(ROOT, name)
    pkg_json = os.path.join(src, "package.json")
    readme = os.path.join(src, "README.md")
    if files is None:
        source_root = os.path.join(src, "src")
        files = []
        for dirpath, _dirnames, filenames in os.walk(source_root):
            for filename in filenames:
                rel = os.path.relpath(os.path.join(dirpath, filename), source_root)
                files.append(rel.replace("\\", "/"))
        files.sort()
    rels = ["package.json", "README.md"] + ["src/" + rel for rel in files]
    missing = [rel for rel in rels if not os.path.isfile(os.path.join(src, *rel.split("/")))]
    if missing:
        sys.stderr.write("%s missing:\n  %s\n" % (name, "\n  ".join(missing)))
        return 1

    with open(pkg_json, "r", encoding="utf-8") as f:
        meta = json.load(f)
    version = str(release_version or bump_patch(meta.get("version") or "0.0.0"))
    out_dir = os.path.join(ROOT, "dist")
    os.makedirs(out_dir, exist_ok=True)
    out_vsix = os.path.join(out_dir, "%s-%s.vsix" % (name, version))

    stage = tempfile.mkdtemp(prefix="yt-vsix-")
    try:
        _copy(pkg_json, os.path.join(stage, "package.json"))
        write_version(os.path.join(stage, "package.json"), version)
        _copy(readme, os.path.join(stage, "README.md"))
        license_copied = False
        for license_name in ("LICENSE", "LICENSE.md", "LICENSE.txt"):
            lic = os.path.join(src, license_name)
            if os.path.isfile(lic):
                _copy(lic, os.path.join(stage, license_name))
                license_copied = True
                break
        if not license_copied:
            shared = os.path.join(ROOT, "LICENSE")
            if os.path.isfile(shared):
                _copy(shared, os.path.join(stage, "LICENSE"))

        media = os.path.join(src, "media")
        if os.path.isdir(media):
            shutil.copytree(media, os.path.join(stage, "media"))
        shared_needed = set()
        for rel in files:
            _stage_source(
                os.path.join(src, "src", *rel.split("/")),
                os.path.join(stage, "src", *rel.split("/")),
                shared_needed,
            )
        for shared_name in close_shared(shared_needed):
            shared = os.path.join(ROOT, "shared", shared_name + ".js")
            _copy(shared, os.path.join(stage, "src", "shared", shared_name + ".js"))
        nm = os.path.join(src, "node_modules")
        if os.path.isdir(nm):
            shutil.copytree(
                nm,
                os.path.join(stage, "node_modules"),
                ignore=shutil.ignore_patterns(".bin"),
            )
            if prune_node_modules:
                prune_node_modules(os.path.join(stage, "node_modules"))

        npx = "npx.cmd" if os.name == "nt" else "npx"
        cmd = [
            npx, "--yes", "--prefer-offline", "@vscode/vsce", "package",
            "--allow-missing-repository",
            "--out", out_vsix,
        ]
        print("packing %s %s" % (name, version), flush=True)
        try:
            r = subprocess.run(cmd, cwd=stage, timeout=180)
        except subprocess.TimeoutExpired:
            sys.stderr.write("vsce package 超时（180 秒）: %s %s\n" % (name, version))
            return 124
        if r.returncode != 0:
            sys.stderr.write("vsce package 失败（退出码 %s）: %s %s\n" % (r.returncode, name, version))
            return r.returncode
        if not os.path.isfile(out_vsix):
            sys.stderr.write("packaging succeeded but VSIX is missing: %s\n" % out_vsix)
            return 1
        write_version(pkg_json, version)
    finally:
        shutil.rmtree(stage, ignore_errors=True)

    print("wrote %s" % out_vsix)
    return 0


def main(name, files=None, prune_node_modules=None):
    with package_lock():
        return _package_main(name, files, prune_node_modules)
