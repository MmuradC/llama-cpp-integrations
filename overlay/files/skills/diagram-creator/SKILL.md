---
name: diagram-creator
inline: true
description: Drawing diagrams in chat with the mermaid tools - which tool for which request, and how to hand the finished diagram to the user so the chat renders it.
---

# Drawing diagrams with the mermaid tools

The chat renders a fenced mermaid block inline. Never draw a diagram as ASCII art,
and never describe one in prose when the user asked to see it.

## When to draw (plans and designs)
- When you lay out a plan or design and three or more steps depend on each other or
  split into branches or parallel parts, add ONE diagram after the plan text: a single
  `mermaid_chart` call with a flowchart of the steps and what waits for what. Skip
  `mermaid_pick` for this.
- Do not draw for a short or purely sequential plan (a numbered list is clearer), for a
  one-line answer, or when the user did not ask for a plan or design. Never draw twice
  for the same plan.

## Which tool
- The user asks about this setup itself (llama.cpp integration, panel, MCP servers,
  routes, "what is wired where"): call `mermaid_architecture` once. It reads the live
  machine, so do not compose that diagram by hand and do not guess if it errors; say
  what the error was.
- Any other diagram: call `mermaid_pick` with the user's request in plain words, then
  write the diagram yourself in the suggested type and call `mermaid_chart` with
  `type_id` and the complete code. Skip `mermaid_pick` when the type is obvious
  (flowchart, sequence, ER, class, state, gantt).

## Writing the code
- Start with the type header (`flowchart TD`, `sequenceDiagram`, ...). No ``` fence
  inside `code`.
- Quote labels that contain brackets, colons, slashes or parentheses: `A["fetch(url)"]`.
- Node ids are plain words without spaces; the readable text goes in the label.
- The chat fits a diagram to the message width, so a wide one shrinks to unreadable
  text. Keep it narrow: at most 3 nodes side by side at any level. A node with more
  than 3 children means group them (one node "Habits: reading, language, history")
  or use `flowchart LR` so the fan-out runs downward. Labels under about 30
  characters, no long sentences inside nodes.
- Keep it to what was asked: under about 25 nodes, ideally 12 or fewer. Split a bigger picture into
  several diagrams instead of one unreadable one.

## When the tool answers with errors
- Fix exactly the lines it lists and call `mermaid_chart` again. Do not switch to
  another diagram type or to ASCII to get around an error.

## Handing it over
- The tool result is the finished block. Put it in your reply verbatim, character
  for character: do not shorten it, re-label nodes, or redraw it.
- The tool result says to add nothing before or after the block. That rule is about
  the block itself staying unchanged. It does NOT remove your answer: when the user
  asked for a plan or an explanation, write that text in full first and put the
  block after it. A reply that is only a diagram is wrong for a plan.
- Do not claim the diagram was saved to a file.
