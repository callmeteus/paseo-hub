# Slack reaction trigger

`slack.reaction` starts a run when a person adds an emoji reaction to a message in a Slack
conversation the bot is in. Use it to turn 👍 and 👎 on the bot's answers into feedback runs.

```yaml
name: reaction-lesson
on:
  slack.reaction:
    connection: slack-t0123456789
    filters:
      reactions: ["+1", "-1"]
      channels: ["*"]
      from_users: ["*"]
      item_from_bot: true
run:
  target:
    daemon: your-daemon
    cwd: /workspace/lessons
  continuation:
    mode: new
  agent:
    provider: codex
    mode: full-access
  prompt: |
    Turn this rating into one general do or don't.
    ${{ paseo.context }}
```

## Filters

Unknown filter keys are rejected. `reactions` and `item_from_bot` are rejected on every other
event, and the text filters (`text`, `regex`, `pattern`, `contains`) are rejected on this one.

| Filter          | Meaning                                                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reactions`     | Emoji names, without colons. `+1` also matches `thumbsup` and `+1::skin-tone-3`; `-1` matches `thumbsdown` and its skin tones. Absent matches every reaction. An empty list or name is rejected. |
| `channels`      | Channel ids. `*` or an absent list is any conversation the bot receives events from.                                                                                                             |
| `from_users`    | The person who reacted, by user id or username. `*` is everyone; an absent list matches no one, as on every Slack event.                                                                         |
| `item_from_bot` | `true` (the default) runs only for a reaction on a message this connection's bot posted. `false` runs for a reaction on any message.                                                             |
| `workspace`     | Slack team id, as on the other Slack events.                                                                                                                                                     |

A reaction by a bot user never runs a trigger, the connection's own bot included. Reactions on
files are ignored. Removing a reaction does not cancel or undo a run.

Hub accepts one event per workspace, message, person, and reaction. A Slack retry, a removed and
re-added thumb, or the same thumb with another skin tone reuses the first receipt and starts no
second run.

## Context and prompt

`${{ paseo.prompt }}` is one line: `Reaction +1 by <reactor> on a message by <author>`.

`${{ paseo.context }}` reads Slack when the run starts:

| Path                                      | Value                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| `slack.event_type`                        | `"reaction"`                                                                               |
| `slack.reaction.name` / `.raw`            | Normalized name (`+1`, `-1`, or the emoji name) and the name Slack sent                    |
| `slack.reactor.id` / `.name`              | The person who reacted                                                                     |
| `slack.reacted_message.channel` / `.ts`   | Where the reacted message is                                                               |
| `slack.reacted_message.thread_ts`         | Root of its thread; absent outside a thread                                                |
| `slack.reacted_message.author.id`/`.name` | Who posted it; `null` when Slack did not say and the message could not be read             |
| `slack.reacted_message.text`              | Text with attachment and block text, cut at 4,000 characters with a trailing `…`           |
| `slack.reacted_message.permalink`         | Link to the message, or `null`                                                             |
| `slack.thread.status` / `.messages`       | The thread root and its newest 20 replies, oldest first, in the shape `slack.message` uses |
| `slack.trigger_message`                   | The reacted message's place, with the reactor as author and the prompt line as text        |

Each accepted reaction is its own conversation: a run never resumes the agent that posted the
reacted message.

## Outputs

`slack.react` adds the emoji to the reacted message; `ts` may name the thread root instead.
`slack.reply` posts in the reacted message's thread, or starts a thread under it when it was a
top-level message. `slack.same_channel` and `slack.same_thread` compare against that same channel
and thread. `slack.post` keeps posting to the channel its grant fixes.

`reply` is granted to every Slack event. To keep the agent out of the rated conversation, add
`reply` to `denied_tools` and grant `slack.post` instead. A failed run's notice still posts in the
reacted message's thread.

## Slack app

Slack delivers `reaction_added` only to an app with the `reactions:read` bot scope and the
`reaction_added` bot event. Both manifests in this repository include them. An existing
installation must add the scope and the event in the app's settings and then reinstall the app
to the workspace. Until then the Slack connection shows **Scope missing** and `slack.reaction`
receives nothing; every other Slack event keeps working.
