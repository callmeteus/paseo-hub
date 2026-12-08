import { message } from "../../i18n/messages.js";

const ACTION_ID = "paseo_failure_details";
const PREFIX = "paseo-fail";
const MAX_DETAILS = 1400;

export interface SlackFailureCard {
  summary: string;
  details: string;
  locale: string;
  organizationId: string;
  expanded: boolean;
}

/**
 * A short sentence, with the daemon text behind a button.
 *
 * The button value carries the collapsed text, so a click can rebuild the card
 * without a database row. Slack caps that value near 2000 characters.
 */
export function slackFailureBlocks(card: SlackFailureCard): Record<string, unknown>[] {
  const label = message(
    card.locale,
    card.expanded ? "failure.details.hide" : "failure.details.show",
  );
  const blocks: Record<string, unknown>[] = [
    { type: "section", text: { type: "mrkdwn", text: card.summary } },
  ];
  if (card.expanded) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: card.details } });
  }
  blocks.push({
    type: "actions",
    elements: [
      {
        type: "button",
        action_id: ACTION_ID,
        text: { type: "plain_text", text: label },
        value: failureCardValue(card),
      },
    ],
  });
  return blocks;
}

export function slackFailureAction(action: {
  action_id?: string | undefined;
  value?: string | undefined;
}): SlackFailureCard | undefined {
  if (action.action_id !== ACTION_ID || action.value === undefined) return undefined;
  const parts = action.value.split("\t");
  if (parts.length < 5 || parts[0] !== PREFIX) return undefined;
  const expanded = parts[1] === "1";
  const locale = parts[2] === "pt-BR" ? "pt-BR" : "en";
  const organizationId = parts[3] ?? "";
  const details = parts.slice(4).join("\t");
  if (organizationId.length === 0 || details.length === 0) return undefined;
  return { summary: "", details, locale, organizationId, expanded: !expanded };
}

function failureCardValue(card: SlackFailureCard): string {
  const details = card.details.replaceAll("\t", " ").slice(0, MAX_DETAILS);
  return [PREFIX, card.expanded ? "1" : "0", card.locale, card.organizationId, details].join("\t");
}
