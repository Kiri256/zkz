from _package_extension import main


if __name__ == "__main__":
    raise SystemExit(main("gitmodules-assistant", (
        "extension.js", "git.js", "config.js", "component_git.js", "status.js", "actions.js",
        "environment.js", "format.js", "view.js", "cli.js", "mcp.js", "load_shared.js",
    )))
