/**
 * Turns GitHub-style Markdown into Slack `chat.postMessage` mrkdwn.
 *
 * Stream chunks of type `markdown_text` are left unchanged: Slack renders standard Markdown there.
 *
 * **Bold** from Markdown becomes `*bold*` (Slack bold). When the input contains `**` or `__`,
 * any remaining single-asterisk spans are treated as Markdown emphasis and become `_italic_`.
 * With no `**`/`__` in the input, single-asterisk spans are left unchanged (Slack-native bold).
 *
 * Code spans and fenced blocks, Slack mentions, channel references, subteam mentions, and
 * existing `<url|label>` links are never modified.
 */

const PH = "\uE000";
const BOLD_MARK = "\uE001";

export function toSlackMrkdwn(text: string): string {
  const saved: string[] = [];
  const stash = (value: string): string => {
    const index = saved.length;
    saved.push(value);
    return `${PH}${index}${PH}`;
  };

  let work = text;
  work = work.replace(/```[\s\S]*?```/gu, stash);
  work = work.replace(/```[\s\S]*$/u, stash);
  work = work.replace(/`[^`\n]*`/gu, stash);
  work = work.replace(/<(?:@|#|!)[^>]*>/gu, stash);
  work = work.replace(/<[^>\s|]+\|[^>]+>/gu, stash);

  const lines = work.split("\n");
  const converted = lines.map((line) => convertLine(line)).join("\n");

  return converted.replace(new RegExp(`${PH}(\\d+)${PH}`, "gu"), (_, index: string) => {
    const slot = saved[Number(index)];
    return slot ?? _;
  });
}

function convertLine(line: string): string {
  const heading = /^(\s*)#{1,6}\s+(.+?)\s*$/u.exec(line);
  if (heading !== null) {
    const [, indent, title] = heading;
    return `${indent}*${convertInline(title ?? "")}*`;
  }

  const dashList = /^(\s*)-\s+(.*)$/u.exec(line);
  if (dashList !== null) {
    const [, indent, body] = dashList;
    return `${indent}• ${convertInline(body ?? "")}`;
  }

  const starList = /^(\s*)\*\s+(.*)$/u.exec(line);
  if (starList !== null) {
    const [, indent, body] = starList;
    return `${indent}• ${convertInline(body ?? "")}`;
  }

  return convertInline(line);
}

function convertInline(segment: string): string {
  let work = segment.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/gu, "<$2|$1>");
  work = work.replace(/~~([^~]+?)~~/gu, "~$1~");

  const boldSlots: string[] = [];
  const bold = (inner: string): string => {
    const index = boldSlots.length;
    boldSlots.push(`*${inner}*`);
    return `${BOLD_MARK}${index}${BOLD_MARK}`;
  };

  work = work.replace(/\*\*([^*]+?)\*\*/gu, (_, inner: string) => bold(inner));
  work = work.replace(/__([^_]+?)__/gu, (_, inner: string) => bold(inner));

  if (/\*\*/u.test(segment) || /__/u.test(segment)) {
    work = work.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/gu, "_$1_");
  }

  return work.replace(new RegExp(`${BOLD_MARK}(\\d+)${BOLD_MARK}`, "gu"), (_, index: string) => {
    const slot = boldSlots[Number(index)];
    return slot ?? _;
  });
}
