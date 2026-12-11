/**
 * The message a run's `reply` posted, kept until the same run finishes with choices.
 *
 * A reply is a plain message, so it carries no card to render blocks on. Without this record
 * the choice buttons would have to go into a message of their own, splitting one answer in
 * two. The reply leaves its timestamp here and `slack_finish` puts the buttons on it.
 */

export interface SlackLastReply {
  /** Thread the reply went into. A finished run drops every record of its thread. */
  threadKey: string;
  /** Timestamp of the message `chat.postMessage` returned. */
  messageTs: string;
  /** Text of that message. Slack needs it back to keep the body when blocks are added. */
  text: string;
}

const replies = new Map<string, SlackLastReply>();

/**
 * Remembers the message one execution just posted.
 *
 * A second reply in the same execution replaces the first: the buttons belong under the last
 * thing the person reads.
 *
 * @param executionId - Execution the reply belongs to
 * @param reply - Message timestamp, its text, and the thread it landed in
 */
export function rememberSlackReply(executionId: string, reply: SlackLastReply): void {
  replies.set(executionId, reply);
}

/**
 * Takes the reply of one execution.
 *
 * Taking removes it, so only the finish that closes this execution can use that message.
 *
 * @param executionId - Execution the reply belongs to
 * @returns The reply, or undefined when this execution never posted one
 */
export function takeSlackReply(executionId: string): SlackLastReply | undefined {
  const reply = replies.get(executionId);
  replies.delete(executionId);
  return reply;
}

/**
 * Drops the replies of one thread.
 *
 * The run is over, so a reply that no finish consumed can never be updated.
 *
 * @param threadKey - Team, channel, and thread of the run
 */
export function forgetSlackReplies(threadKey: string): void {
  for (const [executionId, reply] of replies) {
    if (reply.threadKey === threadKey) replies.delete(executionId);
  }
}

/** Clears every record. Tests call this so one case cannot see another case's reply. */
export function resetSlackRepliesForTests(): void {
  replies.clear();
  repliedExecutions.clear();
  reactedExecutions.clear();
}

/**
 * Executions that put a reaction on a message.
 *
 * Together with the replies, it tells a run that did something in the thread from one that
 * looked at the message and decided it was not for it.
 */
const reactedExecutions = new Set<string>();

/** Records that this execution reacted to a message. */
export function noteSlackRunReacted(executionId: string): void {
  reactedExecutions.add(executionId);
}

/** Whether this execution reacted to a message. */
export function slackRunReacted(executionId: string): boolean {
  return reactedExecutions.has(executionId);
}

/** Drops the reaction record once the run is closed. */
export function forgetSlackRunReacted(executionId: string): void {
  reactedExecutions.delete(executionId);
}

/**
 * Executions that put at least one message in their thread.
 *
 * The Hub reads this when a run closes, to tell a run that answered from one that ended
 * without saying anything. It lives in memory, like the last reply above: a Hub restart in the
 * middle of a run forgets it, and the worst outcome is one extra notice after an answer.
 */
const repliedExecutions = new Set<string>();

/** Records that this execution posted a message to its thread. */
export function noteSlackRunReplied(executionId: string): void {
  repliedExecutions.add(executionId);
}

/** Whether this execution posted a message to its thread. */
export function slackRunReplied(executionId: string): boolean {
  return repliedExecutions.has(executionId);
}

/** Drops the record once the run is closed and its notice, if any, was decided. */
export function forgetSlackRunReplied(executionId: string): void {
  repliedExecutions.delete(executionId);
}
