import assert from "node:assert/strict";
import { parseCompiledHubConfig } from "../../config/compiler.js";
import { parseProjectConfiguration } from "../../configuration/store.js";
import type { ProjectConfigurationRevisionRecord } from "../../db/types.js";
import { describe, it } from "vitest";
import {
  compileTriggerDocument,
  parseTriggerDocument,
  serializeTriggerDocument,
  TriggerDocumentError,
} from "./index.js";
import { singleAgentRun } from "./schema.js";

function unknownGuardrail(error: unknown): boolean {
  assert.ok(error instanceof TriggerDocumentError);
  const mentionsGuardrails = error.issues.some((issue) =>
    issue.path.join(".").startsWith("run.guardrails"),
  );
  assert.equal(mentionsGuardrails, true);
  return true;
}

function reportsIssue(error: unknown, path: string, message: RegExp): boolean {
  return (
    error instanceof TriggerDocumentError &&
    error.issues.some((issue) => issue.path.join(".") === path && message.test(issue.message))
  );
}

function reportsMissingEvent(error: unknown): boolean {
  return (
    error instanceof TriggerDocumentError &&
    error.issues.some(
      ({ path, message }) => path.join(".") === "on" && /at least one event/u.test(message),
    )
  );
}

function reportsScheduledRequiredInput(error: unknown): boolean {
  return (
    error instanceof TriggerDocumentError &&
    error.issues.some(
      ({ path, message }) => path.join(".") === "inputs.focus" && /schedule/u.test(message),
    )
  );
}

function reportsMissingOutcomeMark(error: unknown): boolean {
  return (
    error instanceof TriggerDocumentError &&
    error.issues.some(({ message }) => /needs a reaction for resolved/u.test(message))
  );
}

function reportsEmptyTitle(error: unknown): boolean {
  return (
    error instanceof TriggerDocumentError &&
    error.issues.some(({ path }) => path.join(".") === "run.title")
  );
}

const trigger = `
name: engineering-requests
enabled: true
on:
  slack.mention:
    connection: acme-slack
    filters:
      channels: [engineering]
      from_users: [U0BNGPZEXT2]
  github.issue_comment:
    connection: getpaseo-github
    filters:
      contains: "@paseo-bot"
      from_users: [boudra]
inputs:
  model:
    type: string
    default: codex
    choices: [codex, claude]
run:
  target:
    daemon: devbox
    cwd: /workspace/company
  agent:
    select: \${{ paseo.inputs.model }}
    choices:
      codex:
        provider: codex
        model: gpt-5.6-sol
      claude:
        provider: claude
        model: claude-opus-5
  max_runtime: 90m
  idle_timeout: 10m
  github:
    connection: getpaseo-github
    repositories: [getpaseo/paseo, getpaseo/hub]
    permissions:
      contents: write
      pull_requests: write
  prompt: |
    Use Paseo when delegation is useful.
    \${{ paseo.prompt }}
  outputs:
    slack.reply:
      max: 5
`;

const slackPostGrant = [
  "    slack.post:",
  "      max: 6",
  "      connection: slack-t0959u3jjtb",
  "      channel: C0BTRPZ54H5",
  "",
].join("\n");

function scheduledSlackPost(outputs: string): string {
  return [
    "name: weekly-report",
    "on:",
    "  schedule.tick:",
    '    recurrence: { start: "2026-12-21T09:00:00", rule: "FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=9", timezone: America/Sao_Paulo }',
    "run:",
    "  target: { daemon: devbox, cwd: /workspace }",
    "  agent: { provider: codex, mode: full-access }",
    "  prompt: Post the weekly report.",
    "  outputs:",
    outputs,
  ].join("\n");
}

describe("self-contained trigger documents", () => {
  it.each([undefined, false, true])("compiles and round-trips background %s", (background) => {
    const yaml =
      background === undefined
        ? trigger
        : trigger.replace(
            "run:",
            `run:
  background: ${background}`,
          );
    const compiled = compileTriggerDocument(yaml);
    assert.equal(singleAgentRun(compiled.authored.run).background, background ?? false);
    assert.equal(compiled.events[0]?.steps[0]?.background, background ?? false);
    assert.equal(
      singleAgentRun(parseTriggerDocument(serializeTriggerDocument(compiled.authored)).run)
        .background,
      background ?? false,
    );
  });

  it("compiles a notice with new_thread and rejects the key on other reactions", () => {
    const document = [
      "name: storm-announce",
      "enabled: true",
      "on:",
      "  slack.message:",
      "    connection: alerts-slack",
      "    filters:",
      '      from_users: ["*"]',
      "run:",
      "  target:",
      "    daemon: runner",
      "    cwd: /workspace",
      "  reactions:",
      "    - id: announce",
      "      notice:",
      '        text: "Storm: ${{ paseo.prompt }}"',
      "        new_thread: true",
      "",
    ].join("\n");
    const compiled = compileTriggerDocument(document);
    const authored = compiled.authored.run;
    assert.ok("reactions" in authored);
    const notice = authored.reactions[0];
    assert.ok(notice !== undefined && "notice" in notice);
    assert.deepEqual(notice.notice, {
      text: "Storm: ${{ paseo.prompt }}",
      new_thread: true,
    });
    assert.deepEqual(compiled.events[0]?.steps[0]?.notice, {
      text: "Storm: ${{ paseo.prompt }}",
      newThread: true,
    });
    const stored = parseCompiledHubConfig({
      environments: [compiled.environment],
      triggers: compiled.events,
    });
    assert.deepEqual(stored.triggers[0]?.steps[0]?.notice, {
      text: "Storm: ${{ paseo.prompt }}",
      newThread: true,
    });

    assert.throws(
      () =>
        compileTriggerDocument(
          document.replace(
            "    - id: announce",
            "    - id: wait\n      wait:\n        for: 1m\n        new_thread: true\n    - id: announce",
          ),
        ),
      (error: unknown) => reportsIssue(error, "run.reactions.0", /Invalid input/u),
    );
    assert.throws(
      () =>
        compileTriggerDocument(
          document.replace(
            "        new_thread: true",
            "        new_thread: true\n        extra: true",
          ),
        ),
      (error: unknown) => reportsIssue(error, "run.reactions.0", /Invalid input/u),
    );
  });

  it("compiles a reaction step that runs without an agent", () => {
    const document = [
      "name: card-stage",
      "enabled: true",
      "on:",
      "  slack.thread_signal:",
      "    filters:",
      '      from_users: ["UCARD"]',
      "      include_bots: true",
      "      regex:",
      '        - "(?i)changed the stage to Resolved"',
      "run:",
      "  target:",
      '    daemon: "*"',
      "    cwd: /workspace",
      "  reactions:",
      "    - id: mark",
      "      react:",
      "        outcome: resolved",
      "        on_outcome:",
      "          resolved: white_check_mark",
      "          pending: hourglass_flowing_sand",
      "",
    ].join("\n");
    const compiled = compileTriggerDocument(document);
    const step = compiled.events[0]?.steps[0];
    assert.deepEqual(step?.react, {
      outcome: "resolved",
      onOutcome: {
        resolved: "white_check_mark",
        pending: "hourglass_flowing_sand",
      },
    });
    // A static step carries no prompt, so nothing launches an agent for it.
    assert.deepEqual(step?.allowOutputs, []);
  });

  it("rejects a reaction step with no emoji for its own outcome", () => {
    const document = [
      "name: card-stage",
      "enabled: true",
      "on:",
      "  slack.thread_signal:",
      "    filters:",
      '      from_users: ["UCARD"]',
      "run:",
      "  target:",
      '    daemon: "*"',
      "    cwd: /workspace",
      "  reactions:",
      "    - id: mark",
      "      react:",
      "        outcome: resolved",
      "        on_outcome:",
      "          pending: hourglass_flowing_sand",
      "",
    ].join("\n");
    assert.throws(() => compileTriggerDocument(document), reportsMissingOutcomeMark);
  });

  it("keeps the daemon model router on the agent and rejects an unknown key", () => {
    const document = [
      "name: router-demo",
      "enabled: true",
      "on:",
      "  telegram.mention:",
      "    filters:",
      '      from_users: ["*"]',
      "run:",
      "  target:",
      '    daemon: "*"',
      "    cwd: /workspace",
      "  agent:",
      "    provider: opencode",
      "    mode: build",
      "    model: opencode/deepseek-v4.1-flash-free",
      "    router: agent-model-fallback",
      "  idle_timeout: 10m",
      "  prompt: |",
      "    oi",
      "",
    ].join("\n");
    const compiled = compileTriggerDocument(document);
    const inline = singleAgentRun(compiled.authored.run).agent;
    assert.ok(!("select" in inline));
    assert.equal(inline.router, "agent-model-fallback");
    const reparsed = singleAgentRun(
      parseTriggerDocument(serializeTriggerDocument(compiled.authored)).run,
    ).agent;
    assert.ok(!("select" in reparsed));
    assert.equal(reparsed.router, "agent-model-fallback");
    assert.throws(() =>
      parseTriggerDocument(
        document.replace("    router: agent-model-fallback", "    routers: nope"),
      ),
    );
  });

  it("compiles optional tool denials and argument limits", () => {
    const yaml = trigger.replace(
      "    slack.reply:\n      max: 5",
      "    slack.reply:\n      max: 5\n      args_limit:\n        content: 1000\n  denied_tools: [question]",
    );
    const compiled = compileTriggerDocument(yaml);
    assert.deepEqual(compiled.events[0]?.deniedTools, ["question"]);
    assert.deepEqual(compiled.events[0]?.steps[0]?.allowOutputs?.[0]?.args_limit, {
      content: 1000,
    });
  });

  it("keeps argument limits when the compiled trigger is stored and read back", () => {
    const compiled = compileTriggerDocument(
      trigger.replace(
        "    slack.reply:\n      max: 5",
        "    slack.reply:\n      max: 5\n      args_limit:\n        content: 1000",
      ),
    );
    const stored = parseCompiledHubConfig({
      environments: [compiled.environment],
      triggers: compiled.events,
    });
    const step = stored.triggers[0]?.steps[0];
    assert.ok(step !== undefined && "allowOutputs" in step);
    assert.deepEqual(step.allowOutputs[0]?.args_limit, { content: 1000 });
  });

  it("compiles slack.post with the destination the author fixed", () => {
    const compiled = compileTriggerDocument(scheduledSlackPost(slackPostGrant));
    const step = compiled.events[0]?.steps[0];
    assert.ok(step !== undefined && "allowOutputs" in step);
    const grant = step.allowOutputs.find((output) => output.type === "slack.post");
    assert.deepEqual(grant, {
      type: "slack.post",
      max: 6,
      required: false,
      connection: "slack-t0959u3jjtb",
      channel: "C0BTRPZ54H5",
    });
    const stored = parseCompiledHubConfig({
      environments: [compiled.environment],
      triggers: compiled.events,
    });
    const storedStep = stored.triggers[0]?.steps[0];
    assert.ok(storedStep !== undefined && "allowOutputs" in storedStep);
    assert.deepEqual(
      storedStep.allowOutputs.find((output) => output.type === "slack.post"),
      grant,
    );
  });

  it("keeps the slack.post destination on an agent inside a reaction flow", () => {
    const compiled = compileTriggerDocument(`
name: weekly-report
on:
  schedule.tick:
    recurrence: { start: "2026-12-21T09:00:00", rule: "FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=9", timezone: America/Sao_Paulo }
run:
  target: { daemon: devbox, cwd: /workspace }
  reactions:
    - agent: { provider: codex, mode: full-access }
      prompt: Report.
      outputs:
        slack.post: { max: 2, connection: slack-t0959u3jjtb, channel: C0BTRPZ54H5 }
`);
    const step = compiled.events[0]?.steps[0];
    assert.ok(step !== undefined && "allowOutputs" in step);
    assert.deepEqual(step.allowOutputs, [
      {
        type: "slack.post",
        max: 2,
        required: false,
        connection: "slack-t0959u3jjtb",
        channel: "C0BTRPZ54H5",
      },
    ]);
  });

  it.each([
    ["channel", "      connection: slack-t0959u3jjtb", "run.outputs.slack.post.channel"],
    ["connection", "      channel: C0BTRPZ54H5", "run.outputs.slack.post.connection"],
  ])("rejects slack.post without a %s", (_missing, destination, path) => {
    assert.throws(
      () => compileTriggerDocument(scheduledSlackPost(`    slack.post:\n${destination}\n`)),
      (error: unknown) => reportsIssue(error, path, /slack\.post requires/u),
    );
  });

  it.each(["channel: C0BTRPZ54H5", "connection: slack-t0959u3jjtb"])(
    "rejects a destination on any other output: %s",
    (destination) => {
      const field = destination.split(":", 1)[0] ?? "";
      assert.throws(
        () =>
          compileTriggerDocument(
            trigger.replace(
              "    slack.reply:\n      max: 5",
              `    slack.reply:\n      ${destination}`,
            ),
          ),
        (error: unknown) =>
          reportsIssue(error, `run.outputs.slack.reply.${field}`, /accepted only by slack\.post/u),
      );
    },
  );

  it("compiles an explicit question opt-in and a runtime warning", () => {
    const yaml = trigger.replace(
      "  max_runtime: 90m",
      "  max_runtime: 90m\n  allow_questions: true\n  runtime_warning: 10m",
    );
    const compiled = compileTriggerDocument(yaml);
    const step = compiled.events[0]?.steps[0];
    assert.equal(step?.allowQuestions, true);
    assert.deepEqual(step?.runtimeWarning, { kind: "duration", ms: 600_000 });
    const again = singleAgentRun(
      parseTriggerDocument(serializeTriggerDocument(compiled.authored)).run,
    );
    assert.equal(again.allow_questions, true);
    assert.equal(again.runtime_warning, "10m");
  });

  it("rejects a runtime warning that is not a duration or a percentage", () => {
    assert.throws(
      () =>
        parseTriggerDocument(
          trigger.replace("  max_runtime: 90m", "  max_runtime: 90m\n  runtime_warning: soon"),
        ),
      /runtime_warning must be a duration/u,
    );
  });

  it("rejects a non-boolean background value", () => {
    assert.throws(
      () => parseTriggerDocument(trigger.replace("run:", 'run:\n  background: "true"')),
      /run.background/,
    );
  });

  it("compiles and preserves a configurable startup timeout", () => {
    const yaml = trigger.replace("  max_runtime: 90m", "  max_runtime: 90m\n  startup_timeout: 3m");
    const compiled = compileTriggerDocument(yaml);
    assert.equal(compiled.events[0]?.steps[0]?.startupTimeoutMs, 180_000);
    assert.equal(
      singleAgentRun(parseTriggerDocument(serializeTriggerDocument(compiled.authored)).run)
        .startup_timeout,
      "3m",
    );
  });

  it("compiles a trigger locale and preserves it through canonical YAML", () => {
    const yaml = trigger.replace("  max_runtime: 90m", "  max_runtime: 90m\n  locale: pt-BR");
    const compiled = compileTriggerDocument(yaml);
    assert.equal(compiled.events[0]?.locale, "pt-BR");
    assert.equal(
      singleAgentRun(parseTriggerDocument(serializeTriggerDocument(compiled.authored)).run).locale,
      "pt-BR",
    );
  });

  it("refuses a locale the catalog does not ship", () => {
    assert.throws(
      () =>
        parseTriggerDocument(
          trigger.replace("  max_runtime: 90m", "  max_runtime: 90m\n  locale: xx-YY"),
        ),
      /locale must be en or pt-BR/u,
    );
  });

  it("carries a flow run locale into every compiled event", () => {
    const compiled = compileTriggerDocument(`
name: flow
on:
  slack.mention:
    connection: acme-slack
    filters: { from_users: ["*"] }
run:
  locale: pt-BR
  target: { daemon: devbox, cwd: /workspace }
  reactions:
    - agent: { provider: codex, mode: full-access }
      prompt: Handle it
      allow_questions: true
      runtime_warning: 10%
`);

    assert.equal(compiled.events[0]?.locale, "pt-BR");
    assert.equal(compiled.events[0]?.steps[0]?.allowQuestions, true);
    assert.deepEqual(compiled.events[0]?.steps[0]?.runtimeWarning, { kind: "ratio", ratio: 0.1 });
  });

  it("compiles an authored title template and preserves it through canonical YAML", () => {
    const title = "Intake · ${{ paseo.execution.id }}";
    const yaml = trigger.replace("  max_runtime: 90m", `  max_runtime: 90m\n  title: "${title}"`);
    const compiled = compileTriggerDocument(yaml);
    assert.equal(compiled.events[0]?.steps[0]?.title, title);
    assert.equal(
      singleAgentRun(parseTriggerDocument(serializeTriggerDocument(compiled.authored)).run).title,
      title,
    );
  });

  it("rejects an empty title at the document boundary", () => {
    assert.throws(
      () =>
        parseTriggerDocument(
          trigger.replace("  max_runtime: 90m", '  max_runtime: 90m\n  title: ""'),
        ),
      reportsEmptyTitle,
    );
  });

  it.each(["0s", "25h", "invalid"])("rejects invalid startup timeout %s", (duration) => {
    assert.throws(
      () =>
        compileTriggerDocument(
          trigger.replace(
            "  max_runtime: 90m",
            `  max_runtime: 90m\n  startup_timeout: ${duration}`,
          ),
        ),
      /startup_timeout/,
    );
  });

  it("compiles every input event to one launch against the inline target and agent choices", () => {
    const compiled = compileTriggerDocument(trigger);

    assert.equal(compiled.authored.name, "engineering-requests");
    assert.equal(compiled.environment.kind, "daemon");
    assert.equal(compiled.events.length, 2);
    assert.deepEqual(
      compiled.events.map(({ on }) => on),
      ["slack.mention", "github.issue_comment"],
    );
    assert.deepEqual(compiled.events[0]?.steps[0]?.agent, {
      selector: "${{ paseo.inputs.model }}",
      choices: {
        codex: { provider: "codex", model: "gpt-5.6-sol" },
        claude: { provider: "claude", model: "claude-opus-5" },
      },
    });
    assert.deepEqual(compiled.events[0]?.steps[0]?.allowOutputs, [
      { type: "slack.reply", max: 5, required: false },
      { type: "slack.react", required: false },
    ]);
    assert.deepEqual(compiled.events[1]?.steps[0]?.allowOutputs, [
      { type: "slack.reply", max: 5, required: false },
      { type: "github.reply", required: false },
    ]);
    assert.equal(compiled.events[0]?.guardrails, undefined);
  });

  it("compiles guardrails onto every event and leaves the prompt alone", () => {
    const rails = [{ id: "slack.same_channel" }, { id: "slack.same_thread", options: {} }];
    const yaml = trigger.replace(
      "  outputs:\n",
      "  guardrails:\n    - id: slack.same_channel\n    - id: slack.same_thread\n      options: {}\n  outputs:\n",
    );
    const compiled = compileTriggerDocument(yaml);
    assert.deepEqual(compiled.events[0]?.guardrails, rails);
    assert.deepEqual(compiled.events[1]?.guardrails, rails);
    const prompt = compiled.events[0]?.steps[0]?.prompt[0];
    assert.equal(prompt?.kind, "text");
    if (prompt?.kind === "text") {
      assert.match(prompt.value, /Use Paseo/);
      assert.doesNotMatch(prompt.value, /same_channel/);
    }
    const stored = parseCompiledHubConfig({
      environments: [compiled.environment],
      triggers: compiled.events,
    });
    assert.deepEqual(stored.triggers[0]?.guardrails, rails);
    assert.deepEqual(
      singleAgentRun(parseTriggerDocument(serializeTriggerDocument(compiled.authored)).run)
        .guardrails,
      rails,
    );
  });

  it("rejects an unknown guardrail id", () => {
    assert.throws(
      () =>
        parseTriggerDocument(
          trigger.replace(
            "  outputs:\n",
            "  guardrails:\n    - id: slack.somewhere_else\n  outputs:\n",
          ),
        ),
      unknownGuardrail,
    );
  });

  it("rejects a bare guardrail string", () => {
    assert.throws(
      () =>
        parseTriggerDocument(
          trigger.replace("  outputs:\n", "  guardrails:\n    - slack.same_channel\n  outputs:\n"),
        ),
      unknownGuardrail,
    );
  });

  it("rejects an unknown guardrail option", () => {
    assert.throws(
      () =>
        parseTriggerDocument(
          trigger.replace(
            "  outputs:\n",
            "  guardrails:\n    - id: slack.same_channel\n      options:\n        extra: true\n  outputs:\n",
          ),
        ),
      unknownGuardrail,
    );
  });

  it("round-trips the semantic document through canonical YAML", () => {
    const parsed = parseTriggerDocument(trigger);
    assert.deepEqual(parseTriggerDocument(serializeTriggerDocument(parsed)), parsed);
  });

  it("allows authenticated manual dispatches when no actor filter is authored", () => {
    const compiled = compileTriggerDocument(`
name: deploy
enabled: true
on:
  manual.run: {}
run:
  target: { daemon: devbox, cwd: /workspace }
  agent: { provider: codex }
  prompt: Handle it
`);

    assert.deepEqual(compiled.events[0]?.filters?.from_users, ["*"]);
    assert.deepEqual(compiled.events[0]?.steps[0]?.allowOutputs, []);
  });

  it("automatically grants an unlimited event-native reply for a new conversational trigger", () => {
    const compiled = compileTriggerDocument(`
name: answer
on:
  slack.mention:
    connection: acme-slack
    filters: { from_users: ["*"] }
run:
  target: { daemon: devbox, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Handle it
`);

    assert.deepEqual(compiled.events[0]?.steps[0]?.allowOutputs, [
      { type: "slack.reply", required: false },
      { type: "slack.react", required: false },
    ]);
  });

  it("rejects a trigger without events at the document boundary", () => {
    assert.throws(
      () =>
        parseTriggerDocument(`
name: empty
on: {}
run:
  target: { daemon: local, cwd: /workspace }
  agent: { provider: codex }
  prompt: run
`),
      reportsMissingEvent,
    );
  });

  it("refuses a schedule beside an input that a tick cannot supply", () => {
    const scheduled = (input: string) => `
name: watch
inputs:
  focus: ${input}
on:
  schedule.tick:
    recurrence: { start: "2026-01-01T09:00:00", rule: "FREQ=DAILY", timezone: UTC }
  manual.run: {}
run:
  target: { daemon: local, cwd: /workspace }
  agent: { provider: codex }
  prompt: run
`;
    assert.equal(
      Object.keys(parseTriggerDocument(scheduled("{ type: string, default: everything }")).on)
        .length,
      2,
    );
    assert.throws(
      () => parseTriggerDocument(scheduled("{ type: string, required: true }")),
      reportsScheduledRequiredInput,
    );
  });
});

it("applies the continuation default when reading old trigger revisions without rewriting their evidence", () => {
  const compiled = compileTriggerDocument(trigger);
  const stored = structuredClone({
    environments: [{ ...compiled.environment, daemonId: "daemon" }],
    triggers: compiled.events,
  });
  for (const event of stored.triggers) for (const step of event.steps) delete step.continuation;
  const revision: ProjectConfigurationRevisionRecord = {
    id: "revision",
    projectId: "project",
    organizationId: "org",
    version: 1,
    sourceKind: "manual",
    sourceEvidence: { kind: "organization_trigger_adapter" },
    rawYaml: trigger,
    normalizedConfiguration: stored,
    validationErrors: null,
    contentHash: "original",
    createdByUserId: "user",
    receivedAt: null,
    createdAt: new Date(),
    validatedAt: new Date(),
  };
  const loaded = parseProjectConfiguration(revision);
  assert.deepEqual(loaded.triggers[0]?.steps[0]?.continuation, { mode: "conversation" });
  assert.equal(stored.triggers[0]?.steps[0]?.continuation, undefined);
  const legacy = parseProjectConfiguration({ ...revision, sourceEvidence: { kind: "manual" } });
  assert.equal(legacy.triggers[0]?.steps[0]?.continuation, undefined);
  const migratedLegacy = parseProjectConfiguration({
    ...revision,
    rawYaml: JSON.stringify({
      name: "preserved-workflow",
      legacy_multistep: { trigger: stored.triggers[0], environments: stored.environments },
    }),
  });
  assert.deepEqual(migratedLegacy, legacy);
});

it("keeps a Cursor model, thinking option, and Fast feature through compile", () => {
  const yaml = `
name: model-pin
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: office
    cwd: /workspace
  agent:
    provider: cursor
    model: grok-4.7
    mode: agent
    thinkingOptionId: high
    features:
      fast: "false"
  prompt: Reply.
`;
  const parsed = parseTriggerDocument(yaml);

  // A single agent, not a named choice
  const run = singleAgentRun(parsed.run);
  if ("choices" in run.agent) {
    assert.fail("expected one agent");
  }

  assert.equal(run.agent.model, "grok-4.7");
  assert.equal(run.agent.thinkingOptionId, "high");
  assert.deepEqual(run.agent.features, { fast: "false" });

  const compiled = compileTriggerDocument(yaml);
  const agent = compiled.events[0]?.steps[0]?.agent;

  // Compile keeps the same agent fields
  if (agent === undefined || "selector" in agent) {
    assert.fail("expected a compiled agent");
  }

  assert.equal(agent.model, "grok-4.7");
  assert.equal(agent.thinkingOptionId, "high");
  assert.deepEqual(agent.features, { fast: "false" });
});

it("rejects a boolean Fast feature", () => {
  const yaml = `
name: model-pin
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: office
    cwd: /workspace
  agent:
    provider: cursor
    mode: agent
    features:
      fast: false
  prompt: Reply.
`;

  assert.throws(() => parseTriggerDocument(yaml), TriggerDocumentError);
});

const reactionFlow = `
name: pause-then-reply
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: office
    cwd: /workspace
  reactions:
    - id: pause
      wait:
        for: 5m
    - id: check
      if:
        condition: "\${{ paseo.prompt == 'later' }}"
        then:
          - id: run
            agent:
              provider: codex
              mode: agent
            prompt: Reply now.
        else:
          - id: later
            wait:
              for: 1h
`;

it("keeps guardrails on a reaction flow", () => {
  const compiled = compileTriggerDocument(
    reactionFlow.replace(
      "  reactions:",
      "  guardrails:\n    - id: slack.same_thread\n  reactions:",
    ),
  );
  assert.deepEqual(compiled.events[0]?.guardrails, [{ id: "slack.same_thread" }]);
});

it("compiles a wait and a condition into ordered steps", () => {
  const compiled = compileTriggerDocument(reactionFlow);
  const steps = compiled.events[0]?.steps;
  assert.equal(steps?.length, 3);
  assert.equal(steps?.[0]?.id, "pause");
  assert.equal(steps?.[0]?.waitMs, 5 * 60 * 1000);
  assert.equal(steps?.[0]?.condition, undefined);

  const reply = steps?.[1];
  const delayed = steps?.[2];
  assert.equal(reply?.id, "run");
  assert.equal(reply?.waitMs, undefined);
  assert.equal(reply?.condition?.kind, "binary");
  assert.equal(delayed?.id, "later");
  assert.equal(delayed?.waitMs, 60 * 60 * 1000);
  assert.equal(delayed?.condition?.kind, "not");
});

const slackAgentDocument = `
name: answer
on:
  slack.mention:
    connection: acme-slack
    filters: { from_users: ["*"] }
run:
  target: { daemon: devbox, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Handle it
  slack_agent:
    display: plan
    session_title: Pedido de hoje
    plan_title: A tratar do pedido
`;

it("grants the Slack agent tools only on the step that opted in", () => {
  const compiled = compileTriggerDocument(slackAgentDocument);
  const step = compiled.events[0]?.steps[0];
  assert.equal(step?.slackAgent?.display, "plan");
  assert.equal(step?.slackAgent?.session_title, "Pedido de hoje");
  const granted = step?.allowOutputs.filter((output) => output.type.startsWith("slack.agent."));
  assert.deepEqual(
    granted?.map((output) => output.type),
    [
      "slack.agent.stage",
      "slack.agent.tool",
      "slack.agent.say",
      "slack.agent.finish",
      "slack.agent.fail",
      "slack.agent.outcome",
      "slack.agent.title",
      "slack.agent.prompts",
    ],
  );
  assert.equal(
    granted?.every((output) => !output.required && output.max === undefined),
    true,
  );
  parseCompiledHubConfig({
    environments: [compiled.environment],
    triggers: compiled.events,
  });

  const flow = compileTriggerDocument(`
name: answer
on:
  slack.message:
    connection: acme-slack
    filters: { from_users: ["*"] }
run:
  target: { daemon: devbox, cwd: /workspace }
  reactions:
    - id: first
      agent: { provider: codex, mode: full-access }
      prompt: First
      slack_agent:
        display: timeline
    - id: second
      agent: { provider: codex, mode: full-access }
      prompt: Second
`);
  const steps = flow.events[0]?.steps;
  assert.equal(steps?.[0]?.slackAgent?.display, "timeline");
  assert.equal(
    steps?.[0]?.allowOutputs.some((output) => output.type === "slack.agent.stage"),
    true,
  );
  assert.equal(steps?.[1]?.slackAgent, undefined);
  assert.equal(
    steps?.[1]?.allowOutputs.some((output) => output.type.startsWith("slack.agent.")),
    false,
  );
});

it("accepts feedback buttons and still rejects a block the schema cannot host", () => {
  const compiled = compileTriggerDocument(
    slackAgentDocument.replace("plan_title: A tratar do pedido", "feedback: true"),
  );
  assert.equal(compiled.events[0]?.steps[0]?.slackAgent?.feedback, true);
  assert.throws(
    () => parseTriggerDocument(slackAgentDocument.replace("display: plan", "display: timeline")),
    /plan_title is only valid when display is plan/u,
  );
  assert.throws(
    () => parseTriggerDocument(slackAgentDocument.replace("slack.mention:", "manual.run:")),
    /slack_agent is only valid when every event is slack.message or slack.mention/u,
  );
});

it("compiles burst thresholds and durations for single-agent and flow runs", () => {
  const single = compileTriggerDocument(`
name: alert-storm
enabled: true
on:
  manual.run: {}
burst:
  threshold: 3
  window: 2m
  quiet: 10m
run:
  target:
    daemon: office
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt: "Storm \${{ paseo.burst.events }} since \${{ paseo.burst.since }}"
`);
  assert.deepEqual(single.events[0]?.burst, {
    threshold: 3,
    windowMs: 120_000,
    quietMs: 600_000,
  });
  parseCompiledHubConfig({ environments: [single.environment], triggers: single.events });

  const flow = compileTriggerDocument(`
name: alert-flow
enabled: true
on:
  manual.run: {}
burst:
  threshold: 4
  window: 30s
  quiet: 1h
run:
  target:
    daemon: office
    cwd: /workspace
  reactions:
    - id: storm
      if:
        condition: "\${{ paseo.burst }}"
        then:
          - id: summarize
            agent:
              provider: codex
              mode: agent
            prompt: "Storm of \${{ paseo.burst.events }}"
        else:
          - id: handle
            agent:
              provider: codex
              mode: agent
            prompt: Handle one alert.
`);
  assert.deepEqual(flow.events[0]?.burst, {
    threshold: 4,
    windowMs: 30_000,
    quietMs: 3_600_000,
  });
  parseCompiledHubConfig({ environments: [flow.environment], triggers: flow.events });
});

it("rejects an invalid burst block", () => {
  const burstTrigger = `
name: alert-storm
enabled: true
on:
  manual.run: {}
burst:
  threshold: 3
  window: 2m
  quiet: 10m
run:
  target:
    daemon: office
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt: Handle it
`;
  assert.throws(
    () => parseTriggerDocument(burstTrigger.replace("threshold: 3", "threshold: 1")),
    /burst\.threshold/u,
  );
  assert.throws(
    () => compileTriggerDocument(burstTrigger.replace("window: 2m", "window: soon")),
    (error: unknown) => {
      assert.ok(error instanceof TriggerDocumentError);
      assert.match(error.message, /burst\.window/u);
      return true;
    },
  );
  assert.throws(
    () => parseTriggerDocument(burstTrigger.replace("quiet: 10m", "quiet: 10m\n  extra: true")),
    TriggerDocumentError,
  );
});

it("rejects a condition with no branch and a wait with a bad duration", () => {
  assert.throws(
    () =>
      parseTriggerDocument(`
name: empty-check
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: office
    cwd: /workspace
  reactions:
    - id: check
      if:
        condition: "\${{ paseo.prompt != '' }}"
        then: []
        else: []
`),
    /true or a false branch/u,
  );
  assert.throws(
    () => compileTriggerDocument(reactionFlow.replace("for: 5m", "for: soon")),
    TriggerDocumentError,
  );
});
