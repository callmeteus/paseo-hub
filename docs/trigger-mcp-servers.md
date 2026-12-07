# Declared MCP servers

A trigger run, and each agent in a reaction flow, can attach MCP servers to the
agent session. The Hub server stays attached under the reserved name `hub`.
Declared tools are preapproved. `denied_tools` still wins: a denied name is not
preapproved, and a required tool that is also denied stops the run.

A server is either a streamable HTTP endpoint or a process the daemon starts on
its own machine. `url` and `command` are exclusive.

```yaml
mcp_servers:
  remote:
    url: https://tools.example/mcp
    headers:
      Authorization: "Bearer ${{ env.TOOL_TOKEN }}"
    required_tools: [alpha, beta]
  local:
    command: node
    args: [/opt/tools/dist/index.js]
    env:
      TOOL_TOKEN: "${{ env.TOOL_TOKEN }}"
    cwd: /opt/tools
    required_tools: [alpha, beta]
```

`headers`, `args`, `env`, `cwd`, and `required_tools` are optional. The server
name uses letters, numbers, dots, underscores, or hyphens, and cannot be `hub`.
`url` is an absolute `http` or `https` URL without userinfo. `command` is the
executable the daemon spawns. `cwd` is a directory on that machine; when it is
omitted, the daemon uses the execution directory. Put the server on `run` for a
single agent, or on the agent reaction in a flow.

The daemon must advertise `features.hubMcpPreflight`. An older daemon already
accepts stdio servers on `create_agent_request` (including `cwd` since v0.13.2),
but it does not list tools before the prompt. Hub refuses to start the agent
until the connected daemon can.

## Secrets

Header values and stdio `env` values are templates. They are resolved when the
agent session is created, from the same environment the execution already
materializes:

- step `env`, including connection values such as `${{ paseo.connections.<slug>.<name> }}`
- dotenv files from earlier `env` steps that succeeded (`env.files`)
- execution authority, when the step uses it

Two template forms read that map:

- `${{ env.NAME }}`, the form trigger documents use
- `${var:NAME}`, the form HTTP steps already use

Any other `${{ ... }}` expression in a header or env value is rejected and the
run does not start. The template is not copied into the log or the conversation,
because it may sit next to a literal secret.

The authored template stays in the trigger and in the durable launch intent.
Resolved values are not written to logs. A continued session keeps the values
from when it was created; changing the declared servers starts a new session,
which resolves the templates again.

A stdio process also inherits the daemon's own environment, so credentials that
already live on that machine stay there. Values in `env` override those names.

## When a server is missing

Before the agent starts, the daemon starts each declared process or connects to
each URL and lists its tools. The run does not start, and the model is not
called, when:

- the server does not respond, the process does not start, or authentication fails
- a name in `required_tools` is absent, or that name is also in `denied_tools`
- a header or env value names an environment variable this run does not have
- the connected daemon cannot list tools before the prompt

The conversation gets a sentence from the trigger locale. The log records the
server name, the missing tool names, and the error text, never a header or env
value.

If the server fails during the run, the tool call returns that error to the
agent. It is not reported as an unknown tool. Hub does not proxy the call.

## Confirmation before a write

An MCP server can ask the client for operator confirmation before it acts (MCP
elicitation). On a Hub run nobody is watching the daemon, so the daemon
forwards the request and the Hub draws it in the conversation that started the
run: the Slack thread or the Telegram chat. The person releases or refuses, and
the tool call continues with that answer.

The daemon must advertise `features.hubMcpElicitation`. An older daemon keeps
the request on its own question card.

```yaml
mcp_servers:
  luckymaker-prod:
    command: node
    args: [/opt/luckymaker-prod/dist/index.js]
    required_tools: [lm_prod_exec]
    elicitation:
      approvers: [U0123ABCD, sre-devops]
      timeout_seconds: 900
```

`approvers` is a list, or one expression such as `${{ values.operators }}`
([trigger values](trigger-values.md)). Each entry is a platform id, a username,
`*` for anyone in the conversation, or `<plugin>:<argument>` (for example
`example-group:admins`). Text around a values expression is kept, and a list
value becomes one entry per item:
`example-group:${{ values.operators }}` with `operators: [admins]` is
`example-group:admins`.

Omitted, only the person whose message started the run may answer. A click from
anyone else leaves the card untouched and answers the person privately (Slack)
or with a short reply (Telegram).

A plugin entry is resolved when the person clicks, for the platform of that
click (Slack or Telegram). The plugin's `resolve(argument, context)` returns
the ids allowed on that platform. Installs register plugins with
`PASEO_HUB_APPROVER_PLUGINS` or `PASEO_HUB_APPROVER_PLUGINS_FILE`:

```json
{
  "plugins": [{ "name": "example-group", "module": "/opt/hub/plugins/example-group.js" }]
}
```

The module exports `resolve`. A successful answer is reused for 30 seconds.
An unknown plugin, a thrown error, or an id list that is not an array of
strings does not accept the click, and the log records the plugin, the
argument, and the reason. That failure never grants access. A literal id,
username, or `*` on the same list still can.

`timeout_seconds` defaults to 900 and cannot exceed what the daemon will wait.
When it passes, the Hub declines, edits the card to say it expired without an
answer, and the tool call ends with the server's own refusal. The buttons never
stay on a card nobody can answer.

A request that asks for fields a button cannot fill (a duration, free text) is
refused instead of invented: the card says which fields were needed, and the
agent gets the refusal. The answer is always recorded in the log with the
server, the tool, the execution id, who answered and when. No header, env
value, or other secret is written.
