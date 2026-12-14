"""Skills for the web UI: reusable task procedures the model loads on demand.

A skill is a directory holding a ``SKILL.md`` with a small frontmatter block::

    ---
    name: desktop-gui-verify
    description: Prove a GUI change on desktop with grim/wtype screenshots.
    ---

    # ...

Only the name and the one-line description go into the system prompt, as a
compact index - the body is read by the model through the ``skill_read`` client
tool, and only when the task actually matches. That is the whole point of the
split: 4000-line procedure files cost nothing until they are needed.

A skill can opt in to being always loaded with ``inline: true`` in the frontmatter.
Its body then goes into the system prompt next to the index, so the model follows it
without having to call ``skill_read`` first. Measured on a 7-step Unity task with
deepseek-v4.1-flash: the model never loaded an on-demand skill by itself (0 reads in
3 runs), while the same text placed in the system prompt cut model calls by about 29%
(36.7 vs 51.7 on average, ranges did not overlap). Use it sparingly - every inline body
costs tokens on every request - which is why the total is capped (INLINE_LIMIT).

Skill directories are searched in this order, first match winning a name:

    $SKILLS_DIRS (os.pathsep separated)  -> ad-hoc overrides
    ~/.config/llama-ui/skills            -> the user's own skills
    <panel state>/skills                 -> skills shipped with a state dir
    <repo>/skills                        -> skills that live with this source tree

    GET    /api/skills         -> {"skills": [...], "index": "<text>", "dirs": [...]}
    GET    /api/skills/{name}  -> one skill with its body
    POST   /api/skills         -> create or update {name, description, body, inline}
    DELETE /api/skills/{name}  -> remove a skill from the writable root

The model never writes skills; only the user does, through these two calls. Writes go
to ONE root (the first SKILLS_DIRS entry, else ~/.config/llama-ui/skills), which ranks
above every other root, so saving a skill that ships with the package shadows it
instead of touching the shipped file, and deleting that copy brings the shipped one
back. A delete moves the folder to ``.trash/`` inside the root rather than erasing it.
"""
from __future__ import annotations

import os
import re
import shutil
import time
from pathlib import Path

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
SKILL_FILE = "SKILL.md"
MAX_BODY = 60_000
MAX_DESCRIPTION = 300
INDEX_LIMIT = 3_000
INLINE_DESCRIPTION = 180
INLINE_LIMIT = 8_000  # bytes of inline skill bodies per request, all skills together
TRUE_VALUES = {"true", "yes", "1", "on", "always"}


def _default_state() -> Path:
    try:
        import config  # type: ignore

        return Path(config.STATE_DIR)
    except Exception:
        return Path.home() / ".local" / "share" / "llama-panel"


def skill_dirs() -> list:
    """Existing skill roots, highest priority first."""
    out = []

    override = os.environ.get("SKILLS_DIRS")

    if override:
        out.extend(Path(part).expanduser() for part in override.split(os.pathsep) if part.strip())

    out.append(Path.home() / ".config" / "llama-ui" / "skills")
    out.append(_default_state() / "skills")
    # panel/backend/skills_store.py -> repo root
    out.append(Path(__file__).resolve().parents[2] / "skills")

    seen = set()
    existing = []

    for path in out:
        key = str(path)

        if key in seen or not path.is_dir():
            continue

        seen.add(key)
        existing.append(path)

    return existing


def writable_root() -> Path:
    """The one root skills are written to: the first override dir, else the user's own."""
    override = os.environ.get("SKILLS_DIRS")

    if override:
        for part in override.split(os.pathsep):
            if part.strip():
                return Path(part).expanduser()

    return Path.home() / ".config" / "llama-ui" / "skills"


def _parse(text: str, fallback_name: str) -> dict:
    meta = {"name": fallback_name, "description": "", "inline": ""}
    body = text

    if text.startswith("---\n"):
        end = text.find("\n---\n", 4)

        if end != -1:
            for line in text[4:end].splitlines():
                key, _, value = line.partition(":")
                key = key.strip()

                if key in meta:
                    meta[key] = " ".join(value.split())

            body = text[end + 5 :]

    name = (meta.get("name") or fallback_name).strip().lower()

    if not NAME_RE.match(name):
        name = fallback_name

    meta["name"] = name
    meta["description"] = (meta.get("description") or "").strip()[:MAX_DESCRIPTION]
    meta["inline"] = str(meta.get("inline") or "").strip().lower() in TRUE_VALUES
    meta["body"] = body.strip()

    return meta


def list_skills() -> list:
    out = []
    seen = set()

    for root in skill_dirs():
        for child in sorted(root.iterdir()):
            path = child / SKILL_FILE

            if not child.is_dir() or not path.is_file():
                continue

            key = child.name.lower()

            if key in seen:
                continue

            try:
                parsed = _parse(path.read_text(encoding="utf-8"), key)
            except OSError:
                continue

            if parsed["name"] in seen:
                continue

            seen.add(key)
            seen.add(parsed["name"])
            out.append(
                {
                    "name": parsed["name"],
                    "description": parsed["description"],
                    "dir": str(child),
                    "path": str(path),
                    "root": str(root),
                    "bytes": len(parsed["body"].encode("utf-8")),
                    "inline": parsed["inline"],
                    "writable": root == writable_root(),
                }
            )

    out.sort(key=lambda item: item["name"])

    return out


def index_text(skills: list | None = None) -> str:
    """The compact index the UI puts in the system prompt."""
    lines = []

    for item in skills if skills is not None else list_skills():
        description = item["description"]

        if len(description) > INLINE_DESCRIPTION:
            description = description[: INLINE_DESCRIPTION - 3].rstrip() + "..."

        lines.append(f"- {item['name']}: {description}".rstrip())

    text = "\n".join(lines)
    text = text if len(text) <= INDEX_LIMIT else text[:INDEX_LIMIT].rsplit("\n", 1)[0] + "\n- ..."
    inline = inline_text(skills)

    return f"{text}\n\n{inline}" if inline else text


def inline_text(skills: list | None = None) -> str:
    """Bodies of the skills marked ``inline: true``, within INLINE_LIMIT bytes in total.

    A skill that does not fit is left out whole rather than cut in the middle of a
    procedure; it stays in the index and can still be loaded with skill_read.
    """
    parts = []
    used = 0

    for item in skills if skills is not None else list_skills():
        if not item.get("inline"):
            continue

        try:
            body = _parse(Path(item["path"]).read_text(encoding="utf-8"), item["name"])["body"]
        except OSError:
            continue

        size = len(body.encode("utf-8"))

        if not body or used + size > INLINE_LIMIT:
            continue

        used += size
        parts.append(f"### {item['name']}\n{body}")

    if not parts:
        return ""

    return "Always-on skills (already loaded, follow them without calling skill_read):\n\n" + "\n\n".join(parts)


class SkillError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def read_skill(name: str) -> dict:
    key = " ".join(str(name or "").split()).strip().lower()

    if not NAME_RE.match(key):
        raise SkillError("name must be a skill slug (letters, digits, - and _)")

    for item in list_skills():
        if item["name"] != key:
            continue

        path = Path(item["path"])

        try:
            text = path.read_text(encoding="utf-8")
        except OSError as exc:
            raise SkillError(f"cannot read {path}: {exc}", 500)

        body = _parse(text, key)["body"]

        if len(body.encode("utf-8")) > MAX_BODY:
            raise SkillError(f"skill body is larger than {MAX_BODY} bytes", 413)

        return {
            "name": key,
            "description": item["description"],
            "dir": item["dir"],
            "body": body,
            "inline": item["inline"],
            "writable": item["writable"],
        }

    known = ", ".join(item["name"] for item in list_skills()) or "none"
    raise SkillError(f"no skill named {key!r} (known: {known})", 404)


def _slug(name: object) -> str:
    key = " ".join(str(name or "").split()).strip().lower()

    if not NAME_RE.match(key):
        raise SkillError("name must be a slug: lowercase letters, digits, - and _, up to 64 characters")

    return key


def write_skill(name: object, description: object, body: object, inline: object = False) -> dict:
    """Create or replace a skill in the writable root. Returns the saved skill."""
    key = _slug(name)
    summary = " ".join(str(description or "").split())[:MAX_DESCRIPTION]
    text = str(body or "").replace("\r\n", "\n").strip()

    if not text:
        raise SkillError("the skill body is empty")

    if len(text.encode("utf-8")) > MAX_BODY:
        raise SkillError(f"skill body is larger than {MAX_BODY} bytes", 413)

    flag = inline is True or str(inline).strip().lower() in TRUE_VALUES
    front = [f"name: {key}", f"description: {summary}"]

    if flag:
        front.insert(1, "inline: true")

    root = writable_root()
    folder = root / key
    target = folder / SKILL_FILE

    try:
        if not folder.exists():
            # an own copy of a shipped skill takes its other files (scripts) along
            for item in list_skills():
                if item["name"] == key:
                    shutil.copytree(item["dir"], folder)
                    break

        folder.mkdir(parents=True, exist_ok=True)
        temp = folder / f".{SKILL_FILE}.tmp"
        temp.write_text("---\n" + "\n".join(front) + "\n---\n\n" + text + "\n", encoding="utf-8")
        os.replace(temp, target)
    except OSError as exc:
        raise SkillError(f"cannot write {target}: {exc}", 500)

    return read_skill(key)


def delete_skill(name: object) -> dict:
    """Move a skill out of the writable root into .trash/. Shipped skills stay."""
    key = _slug(name)
    folder = writable_root() / key

    if not (folder / SKILL_FILE).is_file():
        known = any(item["name"] == key for item in list_skills())

        if known:
            raise SkillError(
                f"{key!r} ships with the package or lives in a read-only folder; "
                "edit it to make your own copy, which can then be deleted",
                409,
            )

        raise SkillError(f"no skill named {key!r}", 404)

    trash = writable_root() / ".trash"
    destination = trash / f"{key}-{time.strftime('%Y%m%d-%H%M%S')}"

    try:
        trash.mkdir(parents=True, exist_ok=True)
        shutil.move(str(folder), str(destination))
    except OSError as exc:
        raise SkillError(f"cannot remove {folder}: {exc}", 500)

    return {"deleted": key, "trash": str(destination)}


def _error(exc: SkillError) -> JSONResponse:
    return JSONResponse({"error": str(exc)}, status_code=exc.status)


async def route_list(request: Request) -> JSONResponse:
    skills = list_skills()

    return JSONResponse(
        {
            "skills": skills,
            "index": index_text(skills),
            "dirs": [str(path) for path in skill_dirs()],
        }
    )


async def route_read(request: Request) -> JSONResponse:
    try:
        return JSONResponse(read_skill(request.path_params["name"]))
    except SkillError as exc:
        return _error(exc)


async def route_write(request: Request) -> JSONResponse:
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse({"error": "expected a JSON body"}, status_code=400)

    if not isinstance(payload, dict):
        return JSONResponse({"error": "expected a JSON object"}, status_code=400)

    try:
        return JSONResponse(
            write_skill(
                payload.get("name"), payload.get("description"), payload.get("body"), payload.get("inline", False)
            )
        )
    except SkillError as exc:
        return _error(exc)


async def route_delete(request: Request) -> JSONResponse:
    try:
        return JSONResponse(delete_skill(request.path_params["name"]))
    except SkillError as exc:
        return _error(exc)


def build_routes() -> list:
    return [
        Route("/api/skills", route_list, methods=["GET"]),
        Route("/api/skills", route_write, methods=["POST"]),
        Route("/api/skills/{name}", route_read, methods=["GET"]),
        Route("/api/skills/{name}", route_delete, methods=["DELETE"]),
    ]
