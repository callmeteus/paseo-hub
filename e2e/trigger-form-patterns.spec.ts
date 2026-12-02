import { expect, type Page } from "@playwright/test";
import { test } from "./app.js";
import { OrganizationTriggers } from "./helpers/triggers.js";

const owner = {
  name: "Pattern Owner",
  email: "pattern-owner@example.com",
  password: "pattern-owner-password",
};

test("a trigger with per-event filters opens in the form, edits, and keeps the rest", async ({
  hub,
  page,
}) => {
  test.setTimeout(120_000);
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
  await expect(page.locator('[id="trigger-regex-slack.message"]')).toHaveValue(/regex:.*alert/u);
  await expect(page.getByRole("combobox", { name: "Locale" })).toHaveAttribute(
    "data-value",
    "pt-BR",
  );
  await expect(page.locator('[id="trigger-output-max-0"]')).toHaveValue("16");
  await expect(page.locator('[id="trigger-include-bots-slack.message"]')).toBeChecked();
  await expect(page.locator('[id="trigger-include-bots-slack.mention"]')).not.toBeChecked();

  await page.screenshot({
    path: "e2e/screenshots/triggers/channel-watch-form.png",
    fullPage: true,
  });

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

async function selectOption(page: Page, label: string, value: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.locator(`[role="option"][data-value=${JSON.stringify(value)}]`).click();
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
