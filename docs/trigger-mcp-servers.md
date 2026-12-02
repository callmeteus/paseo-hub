# Declared MCP servers

A trigger run, and each agent in a reaction flow, can attach streamable HTTP MCP
servers to the agent session. The Hub server stays attached under the reserved
name `hub`. Declared tools are preapproved. `denied_tools` still wins: a denied
name is not preapproved, and a required tool that is also denied stops the run.

```yaml
mcp_servers:
  tools:
    url: https://tools.example/mcp
    headers:
      Authorization: "Bearer ${{ env.TOOL_TOKEN }}"
    required_tools: [alpha, beta]
```

`headers` and `required_tools` are optional. The server name uses letters, numbers,
dots, underscores, or hyphens, and cannot be `hub`. `url` is an absolute `http`
or `https` URL without userinfo. Put the server on `run` for a single agent, or
on the agent reaction in a flow.

## Secrets

Header values are templates. They are resolved when the agent session is created,
from the same environment the execution already materializes:

- step `env`, including connection values such as `${{ paseo.connections.<slug>.<name> }}`
- dotenv files from earlier `env` steps that succeeded (`env.files`)
- execution authority, when the step uses it

Two template forms read that map:

- `${{ env.NAME }}`, the form trigger documents use
- `${var:NAME}`, the form HTTP steps already use

Any other `${{ ... }}` expression in a header is rejected and the run does not
start. The template is not copied into the log or the conversation, because it
may sit next to a literal secret.

The authored template stays in the trigger and in the durable launch intent.
Resolved header values are not written to logs. A continued session keeps the
headers from when it was created; changing the declared servers starts a new
session, which resolves the headers again.

## When a server is missing

Before the agent starts, Hub connects to each declared server and lists its
tools. The run does not start, and the model is not called, when:

- the server does not respond, or authentication fails
- a name in `required_tools` is absent, or that name is also in `denied_tools`
- a header names an environment variable this run does not have

The conversation gets a sentence from the trigger locale. The log records the
server name, the missing tool names, and the error text, never the header.

If the server fails during the run, the tool call returns that error to the
agent. It is not reported as an unknown tool.
