import { mkdir } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const layoutShots = process.env["TRIGGER_FORM_LAYOUT_SHOTS"];

const owner = {
  name: "Pattern Owner",
  email: "pattern-owner@example.com",
  password: "pattern-owner-password",
};

test("a trigger with per-event filters opens in the form, edits, and keeps the rest", async ({
  hub,
  page,
}) => {
  test.setTimeout(180_000);
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const daemon = await hub.connectProviderDaemon("owner", "Acme");
  await hub.seedSlackConnection("owner", "company-slack", "Acme Slack");
  const triggers = new OrganizationTriggers(page);

  await page.getByRole("link", { name: "Triggers", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Automations", level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "New automation", exact: true }).click();
  await expect(page).toHaveURL(/\/triggers\/new$/u);
  await page.getByLabel("Name", { exact: true }).fill("channel-watch");
  await selectOption(page, "When this happens", "manual.run");
  await selectOption(page, "Run on daemon", daemon);
  await page.getByLabel("Working directory").fill("/workspace");
  await selectOption(page, "Agent", "opencode/gateway/vendor/model-v1");
  await selectOption(page, "Execution mode", "full-access");
  await selectOption(page, "Thinking", "low");
  await page.getByLabel("Instructions", { exact: true }).fill("Handle the alert.");
  await triggers.switchToYaml();
  await triggers.replaceYaml(channelWatchYaml(daemon));
  await triggers.save("channel-watch");

  await triggers.openTrigger("channel-watch");
  await expect(page.getByRole("radio", { name: "Form" })).toBeChecked();
  await expect(page.getByText("This YAML uses features the form cannot represent")).toHaveCount(0);
  const message = page.getByRole("region", { name: "New message in channel" });
  const mention = page.getByRole("region", { name: "Slack mention" });
  await expect(message.locator('[id="trigger-regex-slack.message"]')).toHaveValue(/regex:.*alert/u);
  await expect(mention.locator('[id="trigger-regex-slack.message"]')).toHaveCount(0);
  await expect(message.locator('[id="trigger-channels-slack.message"]')).toBeVisible();
  await expect(mention.locator('[id="trigger-channels-slack.mention"]')).toBeVisible();
  await expect(message.locator('[id="trigger-channels-slack.mention"]')).toHaveCount(0);
  await expect(message.getByRole("radio", { name: "Every line" })).toBeChecked();
  await expect(mention.getByRole("radio", { name: "Every line" })).toBeVisible();
  await expect(message.getByRole("radiogroup", { name: "Audience" })).toBeVisible();
  await expect(mention.getByRole("radiogroup", { name: "Audience" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Who can invoke it" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Locale" })).toHaveAttribute(
    "data-value",
    "pt-BR",
  );
  await expect(page.locator('[id="trigger-output-max-0"]')).toHaveValue("16");
  await expect(message.locator('[id="trigger-include-bots-slack.message"]')).toBeChecked();
  await expect(mention.locator('[id="trigger-include-bots-slack.mention"]')).not.toBeChecked();
  await expect(message.locator('[id="trigger-include-bots-slack.mention"]')).toHaveCount(0);

  await page.screenshot({
    path: "e2e/screenshots/triggers/channel-watch-form.png",
    fullPage: true,
  });
  await captureLayout(page, "after-two-events");
  const viewport = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(message).toBeVisible();
  await captureLayout(page, "after-mobile");
  await page.setViewportSize(viewport);

  await triggers.switchToYaml();
  await triggers.replaceYaml(telegramMentionYaml(daemon));
  await triggers.switchToForm();
  await expect(page.getByLabel("Groups", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Who can invoke it" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Telegram mention" })).toHaveCount(0);
  await captureLayout(page, "after-telegram");

  await triggers.switchToYaml();
  await triggers.replaceYaml(singleSlackYaml(daemon));
  await triggers.switchToForm();
  await expect(page.getByLabel("Channels", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Who can invoke it" })).toBeVisible();
  await expect(page.getByRole("region", { name: "New message in channel" })).toHaveCount(0);
  await captureLayout(page, "after-single");

  await triggers.switchToYaml();
  await triggers.replaceYaml(channelWatchYaml(daemon));
  await triggers.switchToForm();
  await expect(page.getByRole("region", { name: "New message in channel" })).toBeVisible();

  await page.getByLabel("Idle timeout").fill("30m");
  await page
    .locator("#trigger-editor-form")
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(page).toHaveURL(/\/triggers$/u);

  await triggers.openTrigger("channel-watch");
  await expect(page.getByLabel("Idle timeout")).toHaveValue("30m");
  await triggers.switchToYaml();
  await triggers.expectYamlContains(
    "locale: pt-BR",
    "idle_timeout: 30m",
    "regex:",
    "alert",
    "max: 16",
  );
});

async function captureLayout(page: Page, name: string) {
  if (layoutShots === undefined || layoutShots.length === 0) return;
  await mkdir(layoutShots, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${layoutShots}/${name}.png`, fullPage: true });
}

async function selectOption(page: Page, label: string, value: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.locator(`[role="option"][data-value=${JSON.stringify(value)}]`).click();
}

function telegramMentionYaml(daemon: string): string {
  return `name: channel-watch
enabled: true
on:
  telegram.mention:
    filters:
      from_users: ["*"]
      groups: ["-1001"]
run:
  locale: pt-BR
  target:
    daemon: ${daemon}
    cwd: /workspace
  agent:
    provider: opencode
    model: gateway/vendor/model-v1
    mode: full-access
    thinkingOptionId: low
  prompt: Handle the alert.
`;
}

function singleSlackYaml(daemon: string): string {
  return `name: channel-watch
enabled: true
on:
  slack.message:
    connection: company-slack
    filters:
      from_users: ["U100"]
      channels: ["C100"]
      include_bots: true
run:
  locale: pt-BR
  target:
    daemon: ${daemon}
    cwd: /workspace
  agent:
    provider: opencode
    model: gateway/vendor/model-v1
    mode: full-access
    thinkingOptionId: low
  prompt: Handle the alert.
`;
}

function channelWatchYaml(daemon: string): string {
  return `name: channel-watch
enabled: true
on:
  slack.message:
    connection: company-slack
    filters:
      from_users: ["U100"]
      channels: ["C100"]
      include_bots: true
      regex:
        - "(?<=x)alert"
        - cpu
  slack.mention:
    connection: company-slack
    filters:
      from_users: ["*"]
      channels: ["C100"]
run:
  locale: pt-BR
  target:
    daemon: ${daemon}
    cwd: /workspace
  agent:
    provider: opencode
    model: gateway/vendor/model-v1
    mode: full-access
    thinkingOptionId: low
  prompt: Handle the alert.
  outputs:
    slack.reply:
      max: 16
  guardrails:
    - id: slack.same_channel
  continuation:
    mode: conversation
  idle_timeout: 45m
  slack_agent:
    display: plan
`;
}
