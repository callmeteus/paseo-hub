/* oxlint-disable eslint-plugin-react-perf/jsx-no-new-function-as-prop -- each case renders one static tree */
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, vi } from "vitest";

import {
  projectTriggerForm,
  type TriggerFieldErrors,
  type TriggerFormValue,
} from "./configuration/editor.js";
import { EventFields } from "./event-fields.js";

vi.mock("./slack/channel-picker.js", () => ({
  SlackChannelPicker: ({ control, value }: { control: { id: string }; value: string }) =>
    createElement("button", { id: control.id, type: "button" }, value),
}));

const slackWatch = `
name: channel-watch
enabled: true
on:
  slack.message:
    connection: workspace
    filters:
      from_users: ["U100"]
      channels: ["C100"]
      include_bots: true
      direct_messages: true
      regex:
        - alert
  slack.mention:
    connection: workspace
    filters:
      from_users: ["*"]
      channels: ["C200"]
run:
  target:
    daemon: runner
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt: Handle the alert.
`;

const slackOnly = `
name: channel-watch
enabled: true
on:
  slack.message:
    connection: workspace
    filters:
      from_users: ["U100"]
      channels: ["C100"]
run:
  target:
    daemon: runner
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt: Handle the alert.
`;

const telegramRooms = `
name: room-watch
enabled: true
on:
  telegram.message:
    filters:
      from_users: ["*"]
      groups: ["-1001"]
      include_bots: true
  telegram.mention:
    filters:
      from_users: ["42"]
      groups: ["-1002"]
run:
  target:
    daemon: runner
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
  prompt: Handle the message.
`;

const githubLabels = `
name: label-watch
enabled: true
on:
  github.issue_label_added:
    connection: acme
    filters:
      from_users: ["*"]
      label: bug
  github.pull_request_label_added:
    connection: acme
    filters:
      from_users: ["octocat"]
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

describe("event field sections", () => {
  it("keeps each event's filters inside that event's section", () => {
    const markup = render(open(slackWatch));
    const message = section(markup, "slack.message");
    const mention = section(markup, "slack.mention");

    assert.match(message, /New message in channel/);
    assert.match(mention, /Slack mention/);
    assert.equal(message.includes("Slack mention"), false);
    assert.equal(mention.includes("New message in channel"), false);

    assertOrder(message, [
      'id="trigger-channels-slack.message"',
      'id="trigger-include-bots-slack.message"',
      'id="trigger-direct-messages-slack.message"',
      'aria-label="Patterns"',
      'id="trigger-regex-slack.message"',
      'for="trigger-slack.message-audience"',
      'id="trigger-slack.message-users"',
    ]);
    assertOrder(mention, [
      'id="trigger-channels-slack.mention"',
      'id="trigger-include-bots-slack.mention"',
      'id="trigger-direct-messages-slack.mention"',
      'id="trigger-regex-slack.mention"',
      'for="trigger-slack.mention-audience"',
    ]);

    assert.match(input(message, "trigger-include-bots-slack.message"), /checked/);
    assert.equal(/checked/u.test(input(mention, "trigger-include-bots-slack.mention")), false);
    assert.match(input(message, "trigger-direct-messages-slack.message"), /checked/);
    assert.match(message, /id="trigger-regex-slack.message"[^>]*>(?:[^<]*\n)*[^<]*alert/u);
    assert.match(message, />C100</);
    assert.match(mention, />C200</);
    assert.equal(mention.includes("C100"), false);
    assert.equal(message.includes("C200"), false);
    assert.match(message, /value="U100"/);
    assert.equal(mention.includes("U100"), false);
    assert.equal(mention.includes("trigger-slack.mention-users"), false);
  });

  it("keeps a telegram event's groups, bots, pattern, and audience in its section", () => {
    const markup = render(open(telegramRooms));
    const posted = section(markup, "telegram.message");
    const mention = section(markup, "telegram.mention");

    assertOrder(posted, [
      'id="trigger-groups-telegram.message"',
      'id="trigger-include-bots-telegram.message"',
      'aria-label="Patterns"',
      'id="trigger-regex-telegram.message"',
      'for="trigger-telegram.message-audience"',
    ]);
    assertOrder(mention, [
      'id="trigger-groups-telegram.mention"',
      'id="trigger-include-bots-telegram.mention"',
      'id="trigger-regex-telegram.mention"',
      'for="trigger-telegram.mention-audience"',
      'id="trigger-telegram.mention-users"',
    ]);
    assert.match(posted, /value="-1001"/);
    assert.match(mention, /value="-1002"/);
    assert.equal(posted.includes("-1002"), false);
    assert.equal(mention.includes("-1001"), false);
    assert.equal(posted.includes("trigger-direct-messages-"), false);
    assert.match(mention, /value="42"/);
  });

  it("keeps a qualifier and the audience inside the event that owns them", () => {
    const markup = render(open(githubLabels));
    const issue = section(markup, "github.issue_label_added");
    const pull = section(markup, "github.pull_request_label_added");

    assert.match(issue, /GitHub issue label added/);
    assert.match(pull, /GitHub pull request label added/);
    assert.match(issue, /id="trigger-qualifier-github\.issue_label_added-label"[^>]*value="bug"/);
    assert.match(
      pull,
      /id="trigger-qualifier-github\.pull_request_label_added-label"[^>]*value="ready"/,
    );
    assert.match(issue, /for="trigger-github\.issue_label_added-audience"/);
    assert.match(pull, /value="octocat"/);
    assert.equal(issue.includes('value="ready"'), false);
    assert.equal(issue.includes("octocat"), false);
    assert.equal(pull.includes('value="bug"'), false);
    assert.equal(issue.includes("trigger-channels-"), false);
    assert.equal(pull.includes("trigger-regex-"), false);
  });

  it("leaves a single event on the card, without a section", () => {
    const markup = render(open(slackOnly));

    assert.equal(markup.includes("data-provider="), false);
    assert.match(markup, /id="trigger-channels-slack\.message"/);
    assert.match(markup, /id="trigger-include-bots-slack\.message"/);
    assert.match(markup, /id="trigger-regex-slack\.message"/);
    assert.equal(markup.includes("trigger-slack.message-audience"), false);
    assert.equal(markup.includes("New message in channel"), false);
  });
});

function open(yaml: string): TriggerFormValue {
  const projection = projectTriggerForm(yaml);
  if (projection.status !== "editable") throw new Error(projection.reason);
  return projection.value;
}

const NO_ERRORS: TriggerFieldErrors = {};

function render(value: TriggerFormValue): string {
  return renderToStaticMarkup(
    <EventFields
      value={value}
      errors={NO_ERRORS}
      organizationSlug="acme"
      onChange={() => undefined}
    />,
  );
}

/** The disclosure for one event, up to the next event's disclosure. */
function section(markup: string, event: string): string {
  const marker = `data-provider="trigger-event-${event}"`;
  const start = markup.indexOf(marker);
  assert.ok(start >= 0, marker);
  const next = markup.indexOf('data-provider="trigger-event-', start + marker.length);
  return markup.slice(start, next === -1 ? undefined : next);
}

function assertOrder(markup: string, tokens: readonly string[]): void {
  let at = -1;
  for (const token of tokens) {
    const next = markup.indexOf(token);
    assert.ok(next > at, token);
    at = next;
  }
}

function input(markup: string, id: string): string {
  const pattern = new RegExp(`<input\\b(?=[^>]*\\bid="${id}")[^>]*>`, "u");
  const found = markup.match(pattern);
  assert.ok(found, id);
  return found[0];
}
