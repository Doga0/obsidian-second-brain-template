"""Check Markdown notes touched by a Codex apply_patch call."""
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TOOL = ROOT / "99 System" / "scripts" / "vault_tool.py"
PATH_LINE = re.compile(r"^\*\*\* (?:Add File|Update File|Move to): (.+)$")
try:
    PROTECTED = tuple(
        str(path).strip("/").replace("\\", "/")
        for path in json.loads((ROOT / "99 System" / "config.json").read_text(encoding="utf-8")).get("protected", [])
    )
except (OSError, ValueError):
    PROTECTED = ()


def changed_notes(patch):
    for line in patch.splitlines():
        match = PATH_LINE.match(line)
        if not match:
            continue
        path = Path(match.group(1))
        full = (path if path.is_absolute() else ROOT / path).resolve()
        try:
            relative = full.relative_to(ROOT)
        except ValueError:
            continue
        rel = relative.as_posix()
        if (full.suffix.lower() == ".md" and full.is_file()
                and not relative.parts[0].startswith(".") and relative.parts[0] != "skills"
                and not any(rel == p or rel.startswith(p + "/") for p in PROTECTED)):
            yield full


def main():
    try:
        event = json.load(sys.stdin)
    except (ValueError, OSError):
        return 0
    if event.get("tool_name") != "apply_patch":
        return 0
    patch = (event.get("tool_input") or {}).get("command") or ""
    problems = []
    for path in sorted(set(changed_notes(patch))):
        payload = json.dumps({"tool_input": {"file_path": str(path)}})
        result = subprocess.run(
            [sys.executable, "-X", "utf8", str(TOOL), "fmtcheck", "--hook"],
            input=payload, text=True, capture_output=True, cwd=ROOT, timeout=25,
        )
        if result.returncode:
            problems.append(result.stderr.strip() or f"Format check failed: {path}")
    if problems:
        print("\n\n".join(problems), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
