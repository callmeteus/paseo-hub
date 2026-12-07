# Trigger values

A trigger document may declare `values`: a map from a name to a string or a list
of strings. The same map is what `${{ values.NAME }}` reads in the prompt, in
included instruction files, and in every place the workflow compiler already
evaluates `values` (a condition, a notice, an environment or agent selector, a
title).

```yaml
name: confirm
on:
  manual.run: {}
values:
  note: release carefully
  operators:
    - admins
run:
  target:
    daemon: office
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt:
    - text: "Note: ${{ values.note }}"
    - include: rules.md
```

Names use the same identifier rule as the trigger name: a lowercase letter,
then lowercase letters, numbers, underscores, or hyphens. A value is a
non-empty string or a non-empty list of non-empty strings. A number, an object,
an empty string, or an empty list is rejected when the document is parsed.

A string is inserted as itself. A list is inserted as JSON, so
`${{ values.operators }}` with the list above becomes `["admins"]`.

Naming a value that the document does not declare is an error. In prompt text,
and in `elicitation.approvers`, that error is reported when the trigger is
compiled. In an included file it is reported when the run renders the prompt,
because the file is read then. A catalog file read later with `load_instruction`
renders the same way, from the values already evaluated for that launch. The
message names the missing value.

`elicitation.approvers` may be the expression itself, or a list of entries that
contain it. A list expands to one entry per item. Text around the expression is
kept, so `example-group:${{ values.operators }}` becomes `example-group:admins`.
See [Declared MCP servers](trigger-mcp-servers.md) for who may click.

Workflow `values` remain expressions. On a trigger document they are this
literal map, compiled into those expressions so the same `${{ values.NAME }}`
path applies.
