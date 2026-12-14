---
name: unity-mcp-efficient
inline: true
description: Fewer model round trips when editing C# in a Unity project through MCP - one compile, one console read, batched probes, no re-reading files already in context.
---

# Working on a Unity project through MCP, with few round trips

Every model call costs a fixed delay before any token is produced, so the number of
calls matters more than the size of each one. Follow these rules.

## Reading
- A file you already read in this conversation, or edited yourself, is in context.
  Do not read it again unless someone else may have changed it. After `edit_file`
  returns `ok` the new text is known; do not read the file back to check.
- Search once with a pattern that covers every spelling you need, not one pattern
  per call. Read the whole region you need in one `read_file`, not line by line.

## Editing
- Make all edits of one change before compiling. Several `edit_file` calls in one
  turn are fine; compile after the last one, not after each.

## Compiling and checking
- After the last edit call `refresh_unity` ONCE with
  `{"compile":"request","mode":"force","wait_for_ready":true}`.
- Then read the console ONCE, errors only. Do not poll it. An empty read right after
  a domain reload is not proof of success: confirm with a single probe such as
  `UnityEditor.EditorUtility.scriptCompilationFailed`.
- Do not chain `validate_script` + `refresh_unity` + `read_console` + `get_sha` for
  the same change. `refresh_unity` with `wait_for_ready` and one console read is
  enough.

## Proving behaviour (execute_code)
- Write ONE probe that loops over every scenario and returns all results as a single
  string or table. Do not run one `execute_code` call per scenario.
- Build any fake objects inside that same probe, destroy them in a `finally` block,
  and return `scene.isDirty` at the end so cleanup is verified in the same call.
- If a probe fails to compile, fix it and run the whole thing again; do not split
  it into smaller probes to find the error.

## Thinking and answering
- Mechanical steps (apply an edit, run the compile, read the console) need no long
  deliberation: act, then look at the result.
- Spend reasoning on the design of the change and on reviewing the diff, not on
  steps whose outcome the next tool result will show anyway.
- Stop as soon as the request is met and verified. Answer in a few lines: what
  changed, what was verified, what was not.

## Never
- Enter play mode, or change scenes, prefabs or assets, unless the user asked.
- Treat "compiled with no errors" as "works": say which behaviour you ran and which
  you did not.
