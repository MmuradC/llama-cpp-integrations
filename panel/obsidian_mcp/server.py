#!/usr/bin/env python3
"""
Obsidian MCP tools for llama.cpp, working directly on a vault FOLDER.

No plugin and no REST API: the vault is a directory of markdown files, so the
tools read and write it the way Obsidian itself does. That keeps the server
usable when Obsidian is closed (and on a machine where Obsidian is not even
installed), and it means the same tools work for a vault that arrives over
Syncthing.

Every path is resolved inside the vault root and refused otherwise - a note
name is user input, and "../../etc/passwd.md" must not be a way out.
"""
import os
import re
from pathlib import Path

from mcp.server.fastmcp import FastMCP

VAULT = Path(os.environ.get("OBSIDIAN_VAULT", str(Path.home() / "Obsidian"))).expanduser().resolve()
MAX_READ = 400_000
MAX_RESULTS = 60

mcp = FastMCP("obsidian")


def _resolve(note: str) -> Path:
    """Vault-relative path, normalised, confined to the vault."""
    candidate = (VAULT / note).resolve() if note else VAULT

    if candidate != VAULT and VAULT not in candidate.parents:
        raise PermissionError(f"{note!r} resolves outside the vault")

    return candidate


def _relative(path: Path) -> str:
    return str(path.relative_to(VAULT))


def _notes() -> list[Path]:
    return sorted(
        path for path in VAULT.rglob("*.md") if ".obsidian" not in path.parts
    )


@mcp.tool()
def obsidian_vault() -> str:
    """Where this vault is, and how many notes it holds."""
    notes = _notes()

    return f"vault: {VAULT}\nnotes: {len(notes)}"


@mcp.tool()
def obsidian_list(folder: str = "") -> str:
    """List notes and folders inside the vault (default: the root)."""
    target = _resolve(folder)

    if not target.is_dir():
        return f"ERROR: {folder!r} is not a folder"

    entries = []

    for path in sorted(target.iterdir(), key=lambda item: (item.is_file(), item.name.lower())):
        if path.name == ".obsidian":
            continue
        entries.append(("d " if path.is_dir() else "- ") + path.name)

    return f"{_relative(target) or '/'}\n" + ("\n".join(entries) or "(empty)")


@mcp.tool()
def obsidian_read(note: str) -> str:
    """Read one note (path relative to the vault, e.g. "Oyun/kural.md")."""
    path = _resolve(note)

    if not path.is_file():
        return f"ERROR: no note at {note!r}"

    text = path.read_text(encoding="utf-8", errors="replace")

    return text[:MAX_READ]


@mcp.tool()
def obsidian_search(query: str, limit: int = 20) -> str:
    """Search note titles and contents; returns matching notes with a snippet."""
    needle = query.strip().lower()

    if not needle:
        return "ERROR: empty query"

    hits = []

    for path in _notes():
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue

        haystack = f"{path.stem}\n{text}".lower()
        index = haystack.find(needle)

        if index < 0:
            continue

        start = max(0, index - 60)
        snippet = re.sub(r"\s+", " ", text[max(0, index - 60):index + 90]).strip()
        hits.append(f"- {_relative(path)}: ...{snippet}...")

        if len(hits) >= min(limit, MAX_RESULTS):
            break

    return "\n".join(hits) or f"no note matches {query!r}"


@mcp.tool()
def obsidian_write(note: str, content: str, overwrite: bool = False) -> str:
    """Create a note (or overwrite one when overwrite=true).

    Parent folders are created as needed. Refuses to clobber an existing note
    unless asked, so a mistyped path cannot erase real notes.
    """
    path = _resolve(note)

    if path.suffix.lower() != ".md":
        path = path.with_suffix(".md")

    if path.exists() and not overwrite:
        return f"ERROR: {_relative(path)} exists; pass overwrite=true to replace it"

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")

    return f"wrote {len(content)} chars to {_relative(path)}"


@mcp.tool()
def obsidian_append(note: str, text: str) -> str:
    """Append text to a note, creating it when it does not exist yet."""
    path = _resolve(note)

    if path.suffix.lower() != ".md":
        path = path.with_suffix(".md")

    path.parent.mkdir(parents=True, exist_ok=True)

    prefix = ""
    if path.exists():
        existing = path.read_text(encoding="utf-8", errors="replace")
        prefix = "" if existing.endswith("\n") or not existing else "\n"

    with path.open("a", encoding="utf-8") as handle:
        handle.write(prefix + text)

    return f"appended {len(text)} chars to {_relative(path)}"


if __name__ == "__main__":
    mcp.run()
