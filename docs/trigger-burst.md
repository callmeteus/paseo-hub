# Trigger burst

A trigger document may declare `burst` at the top level. It collapses a storm of
matching events into one run and suppresses the rest of the storm.

```yaml
name: alerts
on:
  slack.message:
    connection: alerts-slack
    filters:
      channels: [alerts]
      from_users: ["*"]
burst:
  threshold: 5
  window: 2m
  quiet: 10m
run:
  target:
    daemon: office
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt: "Alert: ${{ paseo.prompt }}"
```

`threshold` is an integer of at least 2: matching events inside `window` that
start a burst. `window` and `quiet` use the same duration syntax as
`max_runtime`: a positive number followed by `ms`, `s`, `m`, or `h`.

Each accepted runnable match has one of three outcomes:

- `normal`: fewer than `threshold` events arrived in `window`, so the run starts
  as usual.
- `start`: this event reaches `threshold` events in `window`. The run starts and
  is marked as the burst run.
- `suppressed`: the burst is active and this event does not start a new burst
  run. No run is created, and `quiet` is measured from this event.

A burst ends after more than `quiet` passes with no matching event. The next
event starts a fresh window. The sliding window keeps counting events during a
burst: if a wave reaches `threshold` events in `window` at least `quiet` after
the burst started, that event is `start` for a new burst run and the rest of
the wave is suppressed. Rejected invocations and interrupt-only matches are
not counted and not gated. A trigger without `burst` starts one run per event.

The burst run carries `paseo.burst`:

- `paseo.burst` is `{ events, since }` on the burst run and `null` on every
  other run.
- `paseo.burst.events` is the number of matching events in the window when the
  burst started.
- `paseo.burst.since` is the ISO time of the oldest event in that window.

These paths work in step and reaction `if` conditions and in `${{ }}` prompt
templates.

```yaml
name: alerts
on:
  slack.message:
    connection: alerts-slack
    filters:
      channels: [alerts]
      from_users: ["*"]
burst:
  threshold: 5
  window: 2m
  quiet: 10m
run:
  target:
    daemon: office
    cwd: /workspace
  reactions:
    - if:
        condition: ${{ paseo.burst }}
        then:
          - id: storm
            agent:
              provider: codex
              mode: agent
            prompt: |
              ${{ paseo.burst.events }} alerts arrived since ${{ paseo.burst.since }}.
              Summarize the channel instead of handling one alert.
        else:
          - id: single
            agent:
              provider: codex
              mode: agent
            prompt: "Handle one alert: ${{ paseo.prompt }}"
```

When every runnable match of an event is suppressed, the provider receipt is
marked dropped with reason `burst_suppressed`.

## Announce the storm in a new thread

A notice step or reaction accepts `new_thread: true`. It posts the rendered text
as a new top-level message in the same Slack channel and team as the run, then
moves the run into that message's thread. Every later step — agent replies, the
`slack_agent` card with its progress and stop button, lifecycle reactions,
notices, and failure or terminal notices — reads the moved context.

```yaml
name: alerts
on:
  slack.message:
    connection: alerts-slack
    filters:
      channels: [alerts]
      from_users: ["*"]
burst:
  threshold: 5
  window: 2m
  quiet: 10m
run:
  target:
    daemon: office
    cwd: /workspace
  guardrails:
    - id: slack.same_channel
  reactions:
    - if:
        condition: ${{ paseo.burst }}
        then:
          - id: announce
            notice:
              text: "Storm: ${{ paseo.burst.events }} alerts since ${{ paseo.burst.since }}"
              new_thread: true
          - id: investigate
            agent:
              provider: codex
              mode: agent
            slack_agent:
              display: timeline
            prompt: |
              Summarize the alert storm and investigate the services affected.
```

The destination is fixed to the run's own Slack channel and team; there is no
channel option. `new_thread: true` on a non-Slack run fails that step.
`slack.same_channel` still allows the new thread because it stays in the same
channel. Do not pair `new_thread` with `slack.same_thread`: that rail compares
the destination against the thread of the triggering message, not the new
thread the run moved into, and would refuse later replies there.
