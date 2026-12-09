# Execution output door

A run's card can move without a model turn. A process the run started in the
background — a follow script watching a build log, a watcher, a queue poller —
can run one of the run's own outputs over HTTP, using the execution-scoped
credential the Hub already hands the agent.

## Why

An agent that has to wake the model for every row of progress pays a full turn
per row, and the model can be slow enough to miss the state it was reporting.
The work itself is not a model decision: the process already knows which row
moved and to what. The door lets it say so directly.

## Endpoint

```
POST /agent-executions/{executionId}/outputs/{outputType}
Authorization: Bearer {execution completion token}
Content-Type: application/json

{ "id": "backend-pdm", "title": "Compiling the PDM backend", "status": "in_progress" }
```

`outputType` is the declared output type, such as `slack.agent.stage`. It is not
a tool name: the door resolves the type to the tool through the same
materialization the model uses.

Responses:

| Status | Meaning                                                                                       |
| ------ | --------------------------------------------------------------------------------------------- |
| `202`  | The output ran.                                                                               |
| `400`  | The arguments do not match the output schema, or the output refused them.                     |
| `401`  | Missing or wrong execution token.                                                             |
| `409`  | The execution is not live, the output is not allowed for this run, or the surface refused it. |
| `500`  | The output threw. It is reported in the log with a request id.                                |

## What it enforces

The door is not a bypass. It reuses the tool-call path, so the output must be in
the run's `allowOutputs`, the arguments must pass the same schema and
`args_limit`, and `denied_tools` still applies. A process can only reach what the
run could already reach — it just does not need the model to do it.

## Credential

The token is the per-execution completion token: an HMAC of the execution id
under the Hub auth secret, stored hashed. The Hub exposes it to the agent process
as environment variables so a background command inherits it:

| Variable                          | Value                                    |
| --------------------------------- | ---------------------------------------- |
| `PASEO_HUB_EXECUTION_ID`          | This execution id.                       |
| `PASEO_HUB_EXECUTION_TOKEN`       | The execution completion token.          |
| `PASEO_HUB_EXECUTION_OUTPUTS_URL` | `{appUrl}/agent-executions/{id}/outputs` |

The agent already carried this token in its `hub` MCP configuration, so the
environment does not widen what the agent can do. A process must treat the
token as a secret: never print it, never put it in a URL query string.

## When not to use it

- A row the model is deciding: keep the tool call.
- Anything that posts a message: the reply/guardrail path is the one that owns
  the thread, and the door enforces the same rails, but a background process
  should not be writing the run's answer.
- A run without a card: the stage output is not allowed, and the door answers
  `409`.

## Example

```sh
curl -fsS -m 5 -X POST "$PASEO_HUB_EXECUTION_OUTPUTS_URL/slack.agent.stage" \
  -H "Authorization: Bearer $PASEO_HUB_EXECUTION_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary '{"id":"backend-pdm","title":"Compiling the PDM backend","status":"in_progress"}'
```

A failure here must never fail the work: the row is a view of the work, not the
work.
