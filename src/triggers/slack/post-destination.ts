/**
 * The destination a `slack.post` grant fixes.
 *
 * The author picks the Slack connection and the channel in the trigger. The agent only writes
 * the text, so any trigger source (a schedule, a webhook, a manual run) can post to Slack and
 * the model can never move the message to another channel or workspace.
 *
 * Kept free of imports: both the trigger document schema and the workflow compiler read it.
 */

/** Output type that posts into a channel fixed by the trigger. */
export const SLACK_POST_OUTPUT_TYPE = "slack.post";

/** The fields only `slack.post` reads. */
const DESTINATION_FIELDS = ["connection", "channel"] as const;

export interface OutputDestinationIssue {
  path: readonly string[];
  message: string;
}

/**
 * Why a grant's destination fields are wrong.
 *
 * `slack.post` needs both `connection` and `channel`. Every other output posts where its event
 * came from, so it takes neither.
 *
 * @param type - Output type, such as `slack.post`
 * @param output - The grant as authored
 * @returns One issue per wrong field, each with its path below the grant
 */
export function outputDestinationIssues(
  type: string,
  output: { connection?: string | undefined; channel?: string | undefined },
): OutputDestinationIssue[] {
  if (type === SLACK_POST_OUTPUT_TYPE) {
    return DESTINATION_FIELDS.filter((field) => output[field] === undefined).map((field) => ({
      path: [field],
      message:
        field === "connection"
          ? "slack.post requires connection: the slug of the Slack connection that posts."
          : "slack.post requires channel: the id of the channel it posts to.",
    }));
  }
  return DESTINATION_FIELDS.filter((field) => output[field] !== undefined).map((field) => ({
    path: [field],
    message: `${field} is accepted only by slack.post.`,
  }));
}
