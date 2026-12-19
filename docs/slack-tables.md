# Slack tables

An agent's Slack message shows a Markdown pipe table as a native Slack table. This covers
`reply`, `slack.post`, a run's last answer the Hub posts for it, and the message
`slack_finish` posts or edits to carry choice buttons. Cards the Hub draws itself (failure
details, elicitation, plan decisions) keep their own blocks. Text streamed onto the agent card
(`slack_say`, `slack_finish` text on a streamed card) stays Markdown; Slack renders that stream
itself.

## What the agent writes

```md
Weekly numbers:

| Owner                      |  Status  |      Revenue |
| -------------------------- | :------: | -----------: |
| <@U123ABC>                 | **done** |   R$ 1,65 mi |
| [api](https://example.com) |   late   | US$ 1.234,56 |
```

- A header row, a separator row of `---` cells with the same number of columns, then the rows.
  Outer pipes are optional. Write `\|` for a pipe inside a cell.
- A table inside a fenced code block stays code.
- Colons in the separator set the alignment: `:---` left, `:---:` center, `---:` right. Without
  colons, a column whose cells are all numbers, percentages, amounts such as `R$ 1,65 mi`, or `—`
  aligns right. The widest text column wraps.
- In a cell, `**bold**` or `*bold*`, `_italic_`, `` `code` ``, `~~strike~~`, `[label](url)`,
  `<url|label>`, `<@U…>`, `<#C…>`, `<!subteam^S…>` and `<!here>` render as rich text: mentions
  are live mentions. Any other cell is plain text.

## Limits and fallback

Slack takes at most 100 rows (header included) and 20 columns per table, and 10,000 cell
characters across every table of one message. A table past a limit is sent as an aligned
monospace code block inside the message instead.

The message `text`, which Slack uses for notifications, always carries the whole message with
each table drawn as a code block. When Slack refuses the blocks (`invalid_blocks`,
`msg_too_long`, or another block error), the Hub posts that text alone once and logs
`Slack refused the table blocks; posting the message as text` with Slack's error. Slack does not
document whether one message may hold two tables; if a workspace refuses it, that message falls
back to code blocks.

The parser and block builder live in `src/triggers/slack/tables.ts`.
