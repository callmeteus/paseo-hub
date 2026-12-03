/**
 * The Slack app the Hub child registers in the e2e suite.
 *
 * It is a webhook app with a known signing secret and a fake bot client, so a
 * button click can travel the real interactivity route and the card it edits is
 * recorded in the output file instead of reaching Slack.
 */
export const SLACK_E2E_APP_ID = "AE2EHUB";
export const SLACK_E2E_TEAM_ID = "TE2EHUB";
export const SLACK_E2E_CHANNEL_ID = "CE2EHUB";
/** Timestamp of the message that started the run. */
export const SLACK_E2E_CARD_TS = "1700000000.000100";
export const SLACK_E2E_SIGNING_SECRET = "hub-e2e-slack-signing-secret";
export const SLACK_E2E_OPERATOR_ID = "phase-five-operator";
