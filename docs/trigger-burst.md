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
