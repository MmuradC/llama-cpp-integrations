#!/usr/bin/env python3
"""Unit tests for skills_store. Run: panel/backend/.venv/bin/python panel/tests/skills-unit.py"""
import os
import sys
import tempfile
from pathlib import Path

tmp = Path(tempfile.mkdtemp(prefix="skills-unit-"))
one = tmp / "first"
two = tmp / "second"
one.mkdir()
two.mkdir()
os.environ["SKILLS_DIRS"] = f"{one}:{two}"
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))
import skills_store as s  # noqa: E402

failures = 0


def check(name, ok, detail=""):
    global failures
    print(f"  {'PASS' if ok else 'FAIL'}  {name}{' - ' + detail if detail else ''}")
    failures += 0 if ok else 1


def write(root, slug, text):
    folder = root / slug
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "SKILL.md").write_text(text, encoding="utf-8")


# Root resolution: the override wins, and the tree's own skills/ dir is used when present. A source tree has none, an installed checkout does; both must pass.
check("override dirs come first", s.skill_dirs()[0] == one, str(s.skill_dirs()[:2]))
tree_skills = Path(s.__file__).resolve().parents[2] / "skills"
check(
    "the tree's skills dir is searched when present",
    (not tree_skills.is_dir()) or any(Path(d) == tree_skills for d in s.skill_dirs()),
    f"{tree_skills} exists={tree_skills.is_dir()}",
)

# the repo ships its own skills (slice-model, code-review, ...), so this file's
# own skills are asserted relative to that baseline instead of from zero
baseline = [item["name"] for item in s.list_skills()]
check(
    "the tree's own skills are listed when present",
    (not tree_skills.is_dir()) or {"code-review", "slice-model"} <= set(baseline),
    str(baseline),
)
check("empty override roots add nothing", [i["name"] for i in s.list_skills()] == baseline)

write(
    one,
    "gui-verify",
    "---\nname: gui-verify\ndescription: Prove a GUI change with screenshots\n---\n\n# Steps\n\n1. grim\n",
)
write(two, "second-skill", "---\nname: second-skill\ndescription: Lives in the second root\n---\nbody\n")
# a directory without SKILL.md is not a skill
(one / "not-a-skill").mkdir()
(one / "not-a-skill" / "README.md").write_text("nope", encoding="utf-8")
# a file directly under a root is not a skill either
(one / "loose.md").write_text("---\nname: loose\ndescription: no\n---\nbody\n", encoding="utf-8")

names = [item["name"] for item in s.list_skills()]
check(
    "finds the skills it was given",
    set(names) - set(baseline) == {"gui-verify", "second-skill"},
    str(sorted(set(names) - set(baseline))),
)
index_lines = s.index_text().splitlines()
check(
    "index has one line per skill",
    len(index_lines) == len(names),
    f"{len(index_lines)} lines / {len(names)} skills",
)
check(
    "index line format is '- name: description'",
    "- gui-verify: Prove a GUI change with screenshots" in index_lines
    and "- second-skill: Lives in the second root" in index_lines,
    str([l for l in index_lines if "second" in l]),
)
check(
    "a directory without SKILL.md and a loose .md are ignored",
    "not-a-skill" not in names and "loose" not in names,
    str(names),
)

got = s.read_skill("gui-verify")
check("read returns the body without frontmatter", got["body"] == "# Steps\n\n1. grim", got["body"])
check("read returns the description", got["description"] == "Prove a GUI change with screenshots")
check("read is case-insensitive and trims", s.read_skill("  GUI-verify ")["name"] == "gui-verify")

try:
    s.read_skill("missing")
    check("unknown skill raises 404", False)
except s.SkillError as exc:
    check("unknown skill raises 404", exc.status == 404 and "second-skill" in str(exc), str(exc))

try:
    s.read_skill("../etc/passwd")
    check("path traversal is rejected", False)
except s.SkillError as exc:
    check("path traversal is rejected", exc.status == 400, str(exc))

# first root wins a name conflict, so a user override can shadow a repo skill
write(two, "gui-verify", "---\nname: gui-verify\ndescription: shadowed\n---\nbody\n")
descriptions = [item["description"] for item in s.list_skills() if item["name"] == "gui-verify"]
check("first root wins a name clash", descriptions == ["Prove a GUI change with screenshots"], str(descriptions))
check("no duplicate names in the index", s.index_text().count("- gui-verify:") == 1)

# frontmatter is optional; the directory name is the fallback
write(one, "no-frontmatter", "Just a body, no frontmatter.\n")
fallback = [item for item in s.list_skills() if item["name"] == "no-frontmatter"]
check("frontmatter is optional", len(fallback) == 1 and fallback[0]["description"] == "")
check("fallback skill body reads", s.read_skill("no-frontmatter")["body"] == "Just a body, no frontmatter.")

# a huge description is capped instead of bloating every system prompt
write(one, "long-desc", "---\nname: long-desc\ndescription: " + "x" * 500 + "\n---\nbody\n")
long_desc = [item for item in s.list_skills() if item["name"] == "long-desc"][0]["description"]
check("description is capped", len(long_desc) <= s.MAX_DESCRIPTION, str(len(long_desc)))
line = [l for l in s.index_text().splitlines() if l.startswith("- long-desc")][0]
check("index line is shortened", len(line) <= s.INLINE_DESCRIPTION + 14, str(len(line)))

# a body over MAX_BODY is refused by read
write(one, "big-body", "---\nname: big-body\ndescription: big\n---\n" + "y" * (s.MAX_BODY + 10) + "\n")
try:
    s.read_skill("big-body")
    check("oversized body is refused", False)
except s.SkillError as exc:
    check("oversized body is refused", exc.status == 413, str(exc))

# the index as a whole is bounded
write(one, "pad", "---\nname: pad\ndescription: " + "z" * 300 + "\n---\nbody\n")
for i in range(20):
    write(one, f"pad-{i}", "---\nname: pad-%d\ndescription: %s\n---\nbody\n" % (i, "q" * 300))
check("index text is bounded", len(s.index_text()) <= s.INDEX_LIMIT + 20, str(len(s.index_text())))


# inline skills: opt-in only, body goes into the index text, never into the list JSON
write(two, "always-on", "---\nname: always-on\ninline: true\ndescription: applies every time\n---\n# Always\nRULE-ALWAYS-ONE\n")
write(two, "on-demand", "---\nname: on-demand\ndescription: loaded when asked\n---\nRULE-ON-DEMAND\n")
listed = {item["name"]: item for item in s.list_skills()}
check("inline flag is parsed", listed["always-on"]["inline"] is True)
check("inline defaults to off", listed["on-demand"]["inline"] is False)
check("list entries never carry a body", all("body" not in item for item in listed.values()))
text = s.index_text()
check("inline body is in the index text", "RULE-ALWAYS-ONE" in text)
check("on-demand body stays out", "RULE-ON-DEMAND" not in text)
check("inline skill keeps its index line", "- always-on: applies every time" in text)
check("inline block has a heading", "Always-on skills" in text)
check("index without inline skills has no inline block", "Always-on skills" not in s.index_text([listed["on-demand"]]))

# the inline total is capped; a skill that does not fit is left out whole
write(two, "huge-a", "---\nname: huge-a\ninline: true\ndescription: a\n---\n" + "A" * (s.INLINE_LIMIT - 100) + "\n")
write(two, "huge-b", "---\nname: huge-b\ninline: true\ndescription: b\n---\n" + "B" * 500 + "\n")
capped = s.inline_text()
check("inline total stays within the cap", len(capped.encode("utf-8")) <= s.INLINE_LIMIT + 600, str(len(capped)))
check("a skill that does not fit is dropped whole", "A" * 50 in capped and "B" * 50 not in capped)
check("a dropped skill is still readable", s.read_skill("huge-b")["body"].startswith("B"))
check("truthy spellings are accepted", s._parse("---\nname: t\ninline: Yes\n---\nx", "t")["inline"] is True)
check("anything else is off", s._parse("---\nname: t\ninline: no\n---\nx", "t")["inline"] is False)

# ---- create / update / delete -------------------------------------------------
print("\n-- write and delete --")
check("the writable root is the first override dir", s.writable_root() == one, str(s.writable_root()))
saved = s.write_skill("my-skill", "Does a thing.\nOn two lines", "# Steps\n1. do it", True)
check("write returns the saved skill", saved["name"] == "my-skill" and saved["inline"] is True and saved["writable"] is True)
check("the description is one line", "\n" not in saved["description"], saved["description"])
file = one / "my-skill" / "SKILL.md"
check("the file has frontmatter then the body", file.read_text().startswith("---\nname: my-skill\ninline: true\n") and "# Steps" in file.read_text())
check("no temp file is left behind", not (one / "my-skill" / ".SKILL.md.tmp").exists())
check("a written inline skill reaches the index text", "### my-skill" in s.index_text())

again = s.write_skill("my-skill", "New text", "second body", False)
check("writing again replaces it", again["body"] == "second body" and again["inline"] is False)
check("inline off is not written", "inline" not in file.read_text())

for bad, what in (("Bad Name", "spaces"), ("../evil", "path traversal"), ("", "empty"), ("A" * 80, "too long")):
    try:
        s.write_skill(bad, "d", "b")
        check(f"a {what} name is refused", False)
    except s.SkillError:
        check(f"a {what} name is refused", True)

try:
    s.write_skill("empty-body", "d", "  \n ")
    check("an empty body is refused", False)
except s.SkillError:
    check("an empty body is refused", True)

try:
    s.write_skill("big", "d", "x" * (s.MAX_BODY + 1))
    check("an oversize body is refused", False)
except s.SkillError as exc:
    check("an oversize body is refused", exc.status == 413)
check("a refused write creates nothing", not (one / "big").exists() and not (one / "empty-body").exists())

# a skill in a lower-priority root is shadowed by an edit, and delete brings it back
write(two, "shipped", "---\nname: shipped\ndescription: from the package\n---\noriginal body\n")
check("the shipped skill is read-only here", next(i for i in s.list_skills() if i["name"] == "shipped")["writable"] is False)
try:
    s.delete_skill("shipped")
    check("deleting a read-only skill is refused", False)
except s.SkillError as exc:
    check("deleting a read-only skill is refused", exc.status == 409, str(exc))
check("the shipped file is untouched by the refusal", (two / "shipped" / "SKILL.md").exists())
s.write_skill("shipped", "my copy", "edited body")
check("editing a shipped skill shadows it", s.read_skill("shipped")["body"] == "edited body")
check("the shipped file itself is unchanged", "original body" in (two / "shipped" / "SKILL.md").read_text())
gone = s.delete_skill("shipped")
check("deleting the copy brings the shipped skill back", s.read_skill("shipped")["body"] == "original body")
check("a delete moves the folder to .trash", Path(gone["trash"]).is_dir() and (Path(gone["trash"]) / "SKILL.md").exists() and not (one / "shipped").exists(), gone["trash"])
try:
    s.delete_skill("never-existed")
    check("deleting an unknown skill is a 404", False)
except s.SkillError as exc:
    check("deleting an unknown skill is a 404", exc.status == 404)
check("the trash dir is not listed as a skill", all(not i["name"].startswith(".") for i in s.list_skills()))

# the HTTP routes
from starlette.applications import Starlette  # noqa: E402
from starlette.testclient import TestClient  # noqa: E402

client = TestClient(Starlette(routes=s.build_routes()))
r = client.post("/api/skills", json={"name": "via-http", "description": "d", "body": "hello", "inline": True})
check("POST /api/skills saves", r.status_code == 200 and r.json()["inline"] is True, r.text[:80])
check("POST with garbage is a 400", client.post("/api/skills", content=b"nope").status_code == 400)
check("POST with a bad name is a 400", client.post("/api/skills", json={"name": "A b", "body": "x"}).status_code == 400)
check("GET shows the new skill with writable", any(i["name"] == "via-http" and i["writable"] for i in client.get("/api/skills").json()["skills"]))
check("DELETE removes it", client.delete("/api/skills/via-http").status_code == 200 and client.get("/api/skills/via-http").status_code == 404)
check("DELETE on a missing skill is a 404", client.delete("/api/skills/via-http").status_code == 404)

print(f"\n{failures} failure(s)")
sys.exit(1 if failures else 0)
