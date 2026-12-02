import { describe, expect, test } from "vitest";
import { parseDocument } from "yaml";
import { patchTriggerYaml, projectTriggerForm } from "./editor.js";
import { eventAudience, eventBots, eventChannelText, eventDirect } from "./form-events.js";
import { ReactionFlow } from "./reaction-form.js";
import { TriggerDocumentSchema } from "./schema.js";

/**
 * Shapes the form has to open. Each one is a generic stand-in for a trigger that used to
 * fall through to YAML, or that the form used to hide while still round-tripping.
 */
const monitoring = `
name: channel-watch
enabled: true
on:
  slack.message:
    connection: workspace
    filters:
      from_users: ["U100"]
      channels: ["C100"]
      include_bots: true
      regex:
        - "(?<=x)alert"
        - cpu
        - disk
  slack.mention:
    connection: workspace
    filters:
      from_users: ["*"]
      channels: ["C100"]
run:
  locale: pt-BR
  target:
    daemon: runner
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
    router: primary
  prompt:
    - include: rules/watch.md
    - text: Handle the alert.
  outputs:
    slack.reply:
      max: 16
    slack.read_messages:
      max: 4
  guardrails:
    - id: slack.same_channel
  continuation:
    mode: conversation
  idle_timeout: 45m
  slack_agent:
    display: plan
`;

const telegramMention = `
name: mention-watch
enabled: true
on:
  telegram.mention:
    filters:
      from_users: ["*"]
      groups: ["-1001"]
      include_bots: false
run:
  locale: pt-BR
  target:
    daemon: runner
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt:
    - include: rules/watch.md
    - load:
        root: /workspace/rules
  outputs:
    telegram.reply:
      max: 12
  continuation:
    mode: conversation
  idle_timeout: 1h
`;

const anyTerm = `
name: token-watch
enabled: true
on:
  slack.message:
    connection: workspace
    filters:
      from_users: ["*"]
      contains_any:
        - "\`"
run:
  locale: en
  target:
    daemon: runner
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt: Handle the token.
  github:
    connection: code
    repositories: [acme/app, acme/web]
    permissions:
      contents: read
    duration: 1h
  outputs:
    slack.reply:
      max: 4
    slack.react:
      max: 2
    slack.read_messages:
      max: 2
  slack_agent:
    display: timeline
`;

const rooms = `
name: room-watch
enabled: true
on:
  slack.message:
    connection: workspace
    filters:
      from_users: ["*"]
      channels: ["C1"]
      direct_messages: true
      include_bots: true
  slack.mention:
    connection: workspace
    filters:
      from_users: ["*"]
      channels: ["C2", "C3"]
run:
  locale: pt-BR
  target:
    daemon: runner
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt:
    - include: rules/watch.md
    - load:
        root: /workspace/rules
  outputs:
    slack.reply:
      max: 8
  guardrails:
    - id: slack.same_thread
  slack_agent:
    display: timeline
    feedback: true
`;

const route = `
name: request-route
enabled: true
max_runtime: 3h
on:
  slack.message:
    connection: workspace
    filters:
      from_users: ["*"]
      regex:
        - deploy
run:
  locale: pt-BR
  target:
    daemon: runner
    cwd: /workspace
  guardrails:
    - id: slack.same_channel
  reactions:
    - id: kind
      agent:
        provider: codex
        mode: agent
      prompt: Classify.
      output:
        schema:
          type: object
      outputs:
        slack.reply:
          max: 4
          required: true
      max_runtime: 10m
      idle_timeout: 2m
    - id: route
      if:
        condition: "\${{ paseo.prompt != '' }}"
        then:
          - id: pause
            wait:
              for: 1m
          - id: files
            env:
              files: ["/workspace/token"]
          - id: fetch
            http:
              method: GET
              url: https://example.com/items
              number_from_prompt: true
              headers:
                Accept: application/json
          - id: send
            http:
              method: POST
              url: https://example.com/items
              number_from_prompt: true
              path: assign
              headers:
                Accept: application/json
          - id: reply
            agent:
              provider: codex
              mode: agent
            prompt: Reply.
            outputs:
              slack.reply:
                max: 2
                required: true
        else:
          - id: note
            notice:
              text: Nothing to do.
`;

const labels = `
name: label-watch
enabled: true
on:
  github.issue_label_added:
    connection: code
    filters:
      from_users: ["*"]
      label: bug
  github.pull_request_label_added:
    connection: code
    filters:
      from_users: ["*"]
      label: ready
run:
  target:
    daemon: runner
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt: Handle the label.
`;

const hiddenPattern = `
name: hidden-pattern
enabled: true
on:
  slack.message:
    connection: workspace
    filters:
      from_users: ["*"]
      regex:
        - "a\\nb"
run:
  target:
    daemon: runner
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt: Reply.
`;

describe("trigger form projection", () => {
  test("opens a two-event watch with its own people, bots, expressions, locale, and grants", () => {
    const form = open(monitoring);
    expect(eventAudience(form, "slack.message")).toBe("U100");
    expect(eventAudience(form, "slack.mention")).toBe("*");
    expect(eventBots(form, "slack.message")).toBe(true);
    expect(eventBots(form, "slack.mention")).toBe(false);
    expect(form.regex?.["slack.message"]).toContain("regex:");
    expect(form.locale).toBe("pt-BR");
    expect(form.outputs?.map((output) => [output.type, output.max])).toEqual([
      ["slack.reply", "16"],
      ["slack.read_messages", "4"],
    ]);
    expect(form.idleTimeout).toBe("45m");
    expect(form.slackAgent.display).toBe("plan");
    expect(same(monitoring)).toBe(true);
    const saved = patchTriggerYaml(monitoring, { ...form, idleTimeout: "30m" });
    expect(saved).toContain("idle_timeout: 30m");
    expect(saved).toContain("locale: pt-BR");
    expect(saved).toContain("router: primary");
    expect(saved).toContain("(?<=x)alert");
    expect(saved).toContain("max: 16");
  });

  test("opens a telegram mention that names no connection and keeps an explicit false", () => {
    const form = open(telegramMention);
    expect(form.event).toBe("telegram.mention");
    expect(form.connection).toBe("");
    expect(form.groups).toBe("-1001");
    expect(eventBots(form, "telegram.mention")).toBe(false);
    expect(form.locale).toBe("pt-BR");
    expect(form.outputs?.[0]).toMatchObject({ type: "telegram.reply", max: "12" });
    expect(form.prompt.map((part) => part.kind)).toEqual(["include", "load"]);
    expect(same(telegramMention)).toBe(true);
    const saved = patchTriggerYaml(telegramMention, { ...form, name: "mention-watch-2" });
    expect(saved).toContain("name: mention-watch-2");
    expect(saved).toContain("include_bots: false");
    expect(saved).toContain("groups:");
    expect(saved).not.toContain("connection:");
    expect(saved).toContain("max: 12");
  });

  test("opens an any-line pattern without rewriting it into text or regex", () => {
    const form = open(anyTerm);
    expect(form.patternMode?.["slack.message"]).toBe("any");
    expect(form.regex?.["slack.message"]).toBe("`");
    expect(form.githubRepositories).toBe("acme/app, acme/web");
    expect(form.slackAgent.display).toBe("timeline");
    expect(form.locale).toBe("en");
    expect(same(anyTerm)).toBe(true);
    const saved = patchTriggerYaml(anyTerm, { ...form, name: "token-watch-2" });
    expect(saved).toContain("contains_any:");
    expect(saved).not.toContain("regex:");
    expect(saved).toContain("acme/web");
    expect(saved).toContain("display: timeline");
  });

  test("opens events that listen to different rooms, bots, and direct messages", () => {
    const form = open(rooms);
    expect(eventChannelText(form, "slack.message")).toBe("C1");
    expect(eventChannelText(form, "slack.mention")).toBe("C2, C3");
    expect(eventDirect(form, "slack.message")).toBe(true);
    expect(eventDirect(form, "slack.mention")).toBe(false);
    expect(eventBots(form, "slack.message")).toBe(true);
    expect(eventBots(form, "slack.mention")).toBe(false);
    expect(form.slackAgent.feedback).toBe(true);
    expect(same(rooms)).toBe(true);
    const saved = patchTriggerYaml(rooms, { ...form, name: "room-watch-2" });
    expect(saved).toContain("direct_messages: true");
    expect(saved).toContain("include_bots: true");
    expect(saved).toContain("feedback: true");
    expect(saved).toContain("max: 8");
  });

  test("opens a reaction flow and leaves schemas, grants, and the document deadline alone", () => {
    const form = open(route);
    const flow = form.flow;
    if (flow === undefined) throw new Error("expected a reaction flow");
    expect(flow.map((reaction) => reaction.type)).toEqual(["agent", "if"]);
    const kind = flow[0];
    if (kind?.type !== "agent") throw new Error("expected an agent");
    expect(kind.outputs).toEqual([
      expect.objectContaining({ type: "slack.reply", max: "4", required: true }),
    ]);
    expect(form.locale).toBe("pt-BR");
    expect(same(route)).toBe(true);
    const note = ReactionFlow.update(flow, "note", { text: "Waiting." });
    const saved = patchTriggerYaml(route, { ...form, flow: note });
    const parsed = TriggerDocumentSchema.parse(parseDocument(saved).toJS());
    expect(parsed.max_runtime).toBe("3h");
    expect(parsed.run).toMatchObject({ locale: "pt-BR" });
    expect(saved).toContain("type: object");
    expect(saved).toContain("required: true");
    expect(saved).toContain("regex:");
    expect(saved).toContain("deploy");
    expect(saved).toContain("number_from_prompt: true");
    expect(saved).toContain("path: assign");
    expect(saved).toContain("Waiting.");
  });

  test("opens two events that filter on different labels", () => {
    const form = open(labels);
    expect(form.qualifiers.label).toBe("bug");
    expect(form.eventQualifiers?.["github.pull_request_label_added"]?.label).toBe("ready");
    expect(same(labels)).toBe(true);
    const saved = patchTriggerYaml(labels, { ...form, name: "label-watch-2" });
    expect(saved).toContain("label: bug");
    expect(saved).toContain("label: ready");
  });

  test("keeps a pattern the field cannot show and still edits the rest", () => {
    const form = open(hiddenPattern);
    expect(form.patternLocked?.["slack.message"]).toBe(true);
    expect(same(hiddenPattern)).toBe(true);
    const saved = patchTriggerYaml(hiddenPattern, { ...form, name: "hidden-pattern-2" });
    expect(saved).toContain("name: hidden-pattern-2");
    expect(saved).toContain("a\\nb");
  });
});

function open(yaml: string) {
  const projection = projectTriggerForm(yaml);
  if (projection.status !== "editable") throw new Error(projection.reason);
  return projection.value;
}

function same(yaml: string): boolean {
  return patchTriggerYaml(yaml, open(yaml)) === yaml;
}
