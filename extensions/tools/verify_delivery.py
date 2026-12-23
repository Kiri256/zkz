# -*- coding: utf-8 -*-
"""Install the four delivered VSIX files and run read-only MCP acceptance probes."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
PROBES = {
    "yt-native": "yt_native_status",
    "yt-code": "yt_code_context",
    "yt-keil": "yt_keil_status",
    "yt-gitmodules": "yt_gitmodules_status",
}


def latest_vsix():
    found = {}
    for name in PROBES:
        files = []
        for file in (ROOT / "dist").glob(name + "-*.vsix"):
            files.append((file.stat().st_mtime_ns, file))
        if not files:
            raise RuntimeError("缺少安装包: " + name)
        found[name] = max(files)[1]
    return found


def package_metadata(vsix):
    with zipfile.ZipFile(vsix) as archive:
        names = archive.namelist()
        candidates = [item for item in names if item.endswith("extension/package.json") or item == "extension/package.json"]
        if not candidates:
            raise RuntimeError("VSIX 缺少 extension/package.json: " + str(vsix))
        return json.loads(archive.read(candidates[0]).decode("utf-8")), names


def js_files(root):
    return sorted((root / "src").rglob("*.js"))


def verify_static(name, vsix):
    meta, archive_names = package_metadata(vsix)
    errors = []
    if meta.get("name") != name:
        errors.append("package.name=%r" % meta.get("name"))
    if meta.get("publisher") != "yt":
        errors.append("publisher=%r" % meta.get("publisher"))
    commands = [item.get("command", "") for item in meta.get("contributes", {}).get("commands", [])]
    if len(commands) != len(set(commands)):
        errors.append("commands 有重复")
    for command in commands:
        if not command.startswith(name + "."):
            errors.append("命令前缀错误: " + command)
    if not archive_names:
        errors.append("VSIX 为空")
    return meta, commands, errors


def verify_installed(name, package_dir):
    errors = []
    files = js_files(package_dir)
    source_text = "\n".join(path.read_text(encoding="utf-8", errors="replace") for path in files)
    for shared_name in set(re.findall(r"loadShared\(\s*'([A-Za-z0-9_]+)'\s*\)", source_text)):
        target = package_dir / "src" / "shared" / (shared_name + ".js")
        if not target.is_file():
            errors.append("缺少共享模块: " + shared_name)
            continue
        pending = [target]
        seen = set()
        while pending:
            current = pending.pop()
            if current in seen:
                continue
            seen.add(current)
            text = current.read_text(encoding="utf-8", errors="replace")
            for dep in re.findall(r"require\(\s*'\./([A-Za-z0-9_]+)'\s*\)", text):
                candidate = current.parent / (dep + ".js")
                if not candidate.is_file():
                    errors.append("共享依赖缺失: %s -> %s" % (current.name, dep))
                else:
                    pending.append(candidate)
    for path in files:
        text = path.read_text(encoding="utf-8", errors="replace")
        for match in re.finditer(r"require\(\s*'(\.[^']+)'\s*\)", text):
            rel = match.group(1)
            target = (path.parent / rel).resolve()
            if target.suffix == "" and not target.with_suffix(".js").is_file() and not (target / "index.js").is_file():
                errors.append("本地依赖缺失: %s -> %s" % (path.name, rel))
            elif target.suffix and not target.is_file():
                errors.append("本地依赖缺失: %s -> %s" % (path.name, rel))
    tools = re.findall(r"(?:\bname:\s*|\btool\(\s*)['\"](yt_[a-z0-9_]+)['\"]", source_text)
    duplicates = sorted(item for item in set(tools) if tools.count(item) > 1)
    if duplicates:
        errors.append("工具名有重复: " + ",".join(duplicates))
    expected = PROBES[name]
    if expected not in tools:
        errors.append("缺少代表性工具: " + expected)
    if name not in source_text:
        errors.append("MCP 服务名未注册: " + name)
    return {"tools": sorted(set(tools)), "sharedFiles": sorted(p.name for p in (package_dir / "src" / "shared").glob("*.js")),
            "errors": errors}


def find_cli(explicit):
    if explicit:
        return explicit
    for command in ("code.cmd", "code"):
        found = shutil.which(command)
        if found:
            return found
    return ""


def git_status(workspace):
    result = subprocess.run(["git", "-C", str(workspace), "status", "--porcelain=v1", "-z"],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode != 0:
        raise RuntimeError("无法读取工作区 Git 状态: " + result.stderr.decode("utf-8", "replace"))
    return result.stdout


def install(cli, extensions_dir, vsix):
    command = [cli, "--extensions-dir", str(extensions_dir), "--install-extension", str(vsix), "--force", "--do-not-sync"]
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            shell=process_is_script(cli), timeout=180)
    if result.returncode != 0:
        raise RuntimeError("安装 VSIX 失败 %s: %s %s" % (vsix.name,
                           result.stdout.decode("utf-8", "replace"), result.stderr.decode("utf-8", "replace")))


def process_is_script(path):
    return os.name == "nt" and str(path).lower().endswith((".cmd", ".bat"))


def installed_package(extensions_dir, name, version):
    expected = Path(extensions_dir) / ("yt." + name + "-" + version)
    if (expected / "package.json").is_file():
        return expected
    for manifest in Path(extensions_dir).glob("*/package.json"):
        try:
            meta = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if meta.get("name") == name and meta.get("version") == version:
            return manifest.parent
    raise RuntimeError("找不到已安装扩展: " + name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", help="只读验证使用的产品工作区")
    parser.add_argument("--code-cli", default="", help="VS Code code/code.cmd 路径")
    parser.add_argument("--skip-install", action="store_true", help="仅做 VSIX 静态检查")
    args = parser.parse_args()
    workspace = Path(args.workspace).resolve()
    if not workspace.is_dir():
        raise RuntimeError("工作区不存在: " + str(workspace))
    before = git_status(workspace)
    files = latest_vsix()
    report = {"ok": True, "workspace": str(workspace), "packages": {}}
    with tempfile.TemporaryDirectory(prefix="yt-vsix-delivery-") as temp:
        extensions_dir = Path(temp) / "extensions"
        extensions_dir.mkdir()
        cli = find_cli(args.code_cli)
        if not args.skip_install and not cli:
            raise RuntimeError("找不到 VS Code code/code.cmd，可用 --code-cli 指定")
        for name, vsix in files.items():
            meta, commands, errors = verify_static(name, vsix)
            item = {"vsix": str(vsix), "id": meta.get("publisher", "") + "." + meta.get("name", ""),
                    "version": meta.get("version", ""), "commands": commands, "errors": errors}
            if not args.skip_install and not errors:
                install(cli, extensions_dir, vsix)
                installed = installed_package(extensions_dir, name, meta["version"])
                static_runtime = verify_installed(name, installed)
                item["tools"] = static_runtime["tools"]
                item["sharedFiles"] = static_runtime["sharedFiles"]
                item["errors"].extend(static_runtime["errors"])
                probe = subprocess.run([
                    "node", str(ROOT / "tools" / "probe_installed.js"),
                    "--extension-root", str(installed), "--name", name, "--workspace", str(workspace)
                ], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=180)
                if probe.returncode != 0:
                    item["errors"].append("运行探针失败: " + probe.stderr.decode("utf-8", "replace"))
                else:
                    item["probe"] = json.loads(probe.stdout.decode("utf-8"))
            if item["errors"]:
                report["ok"] = False
            report["packages"][name] = item
    after = git_status(workspace)
    report["workspaceUnchanged"] = before == after
    if before != after:
        report["ok"] = False
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False), file=sys.stderr)
        raise
