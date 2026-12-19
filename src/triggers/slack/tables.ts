/**
 * Turns GitHub-style pipe tables in an outbound Slack message into Block Kit `table` blocks.
 *
 * A message with at least one table Slack can show goes out as `section` blocks for the text and
 * one `table` block per table, in the order they were written. The message `text` is always the
 * whole message as mrkdwn with each table drawn as an aligned code block: Slack shows it in
 * notifications, and the sender posts it alone when Slack refuses the blocks.
 *
 * A message with no table keeps today's shape: `text` only, no blocks.
 */
import { toSlackMrkdwn } from "./mrkdwn.js";

export type SlackBlock = Record<string, unknown>;

type ColumnAlign = "left" | "center" | "right";

/** One pipe table read from Markdown. Cells keep their inline Markdown or mrkdwn. */
export interface MarkdownTable {
  header: string[];
  /** Alignment the separator row asked for; `undefined` where it has no colon. */
  align: (ColumnAlign | undefined)[];
  rows: string[][];
}

export type MarkdownSegment =
  | { kind: "text"; text: string }
  | { kind: "table"; table: MarkdownTable };

/** What `chat.postMessage` receives: `blocks` only when a table became a table block. */
export interface SlackOutboundMessage {
  text: string;
  blocks?: SlackBlock[];
}

/** Slack's limits for table blocks, and for sections and blocks in one message. */
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 20;
const MAX_TABLE_CELL_CHARS = 10_000;
const MAX_SECTION_CHARS = 3_000;
const MAX_MESSAGE_BLOCKS = 50;
const FENCE_CLOSE = "\n```";

/**
 * Cuts Markdown into text and pipe tables, in order.
 *
 * A table is a header row, a separator row of `---` cells with the same width, then every
 * following non-blank line that has a pipe. Agents also write tables without the separator row,
 * or inside a fenced code block to keep the columns aligned: three or more pipe rows with the same
 * width read as a table, and so does a fenced block (no language, or md/markdown/table/text) whose
 * every line is a pipe row of the same width. Any other fenced block stays code.
 *
 * @param markdown - Outbound message, Markdown or mrkdwn
 * @returns Segments that rejoin with `\n` into the lines they came from
 */
export function splitMarkdownTables(markdown: string): MarkdownSegment[] {
  const lines = markdown.split("\n");
  const segments: MarkdownSegment[] = [];
  let text: string[] = [];
  let fence: string | undefined;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const marker = fenceMarker(line);
    if (fence === undefined && marker !== undefined) {
      const fenced = readFencedTable(lines, index, marker);
      if (fenced !== undefined) {
        if (text.length > 0) segments.push({ kind: "text", text: text.join("\n") });
        text = [];
        segments.push({ kind: "table", table: fenced.table });
        index = fenced.end;
        continue;
      }
    }
    if (fence !== undefined || marker !== undefined) {
      fence = nextFence(fence, line, marker);
      text.push(line);
      index += 1;
      continue;
    }
    const table = readTable(lines, index);
    if (table === undefined) {
      text.push(line);
      index += 1;
      continue;
    }
    if (text.length > 0) segments.push({ kind: "text", text: text.join("\n") });
    text = [];
    segments.push({ kind: "table", table: table.table });
    index = table.end;
  }
  if (text.length > 0) segments.push({ kind: "text", text: text.join("\n") });
  return segments;
}

/**
 * Builds the `chat.postMessage` body for an outbound message.
 *
 * @param markdown - Outbound message, Markdown or mrkdwn
 * @returns `text` alone when no table fits Slack's limits, otherwise `text` and `blocks`
 */
export function buildSlackMessage(markdown: string): SlackOutboundMessage {
  const segments = splitMarkdownTables(markdown);
  if (!segments.some((segment) => segment.kind === "table")) {
    return { text: toSlackMrkdwn(markdown) };
  }
  const text = segments
    .map((segment) =>
      segment.kind === "text" ? toSlackMrkdwn(segment.text) : renderTableAsCodeBlock(segment.table),
    )
    .join("\n");
  const blocks = tableMessageBlocks(segments);
  if (blocks === undefined || blocks.length > MAX_MESSAGE_BLOCKS) return { text };
  return { text, blocks };
}

/**
 * Blocks for a message body that other blocks, such as choice buttons, follow.
 *
 * @param markdown - Message body
 * @returns The fallback text, the blocks with tables, and the same body as sections only when
 *   a table became a table block
 */
export function slackContentBlocks(markdown: string): {
  text: string;
  blocks: SlackBlock[];
  textOnlyBlocks?: SlackBlock[];
} {
  const message = buildSlackMessage(markdown);
  const textOnly = slackSectionBlocks(message.text);
  if (message.blocks === undefined) return { text: message.text, blocks: textOnly };
  return { text: message.text, blocks: message.blocks, textOnlyBlocks: textOnly };
}

/**
 * Cuts mrkdwn into section blocks of at most 3,000 characters.
 *
 * A cut prefers a paragraph break, then a line break. A code block cut in two is closed at the
 * end of one section and opened again at the start of the next.
 *
 * @param mrkdwn - Slack mrkdwn
 * @returns One section per piece, in order; none for blank text
 */
export function slackSectionBlocks(mrkdwn: string): SlackBlock[] {
  const blocks: SlackBlock[] = [];
  let rest = trimNewlines(mrkdwn);
  while (rest.length > MAX_SECTION_CHARS) {
    const limit = MAX_SECTION_CHARS - FENCE_CLOSE.length;
    const end = sectionCut(rest, limit);
    let piece = trimNewlines(rest.slice(0, end));
    rest = trimNewlines(rest.slice(end));
    if (countFences(piece) % 2 === 1) {
      piece = `${piece}${FENCE_CLOSE}`;
      rest = `\`\`\`\n${rest}`;
    }
    if (piece.length > 0) blocks.push(sectionBlock(piece));
  }
  if (rest.length > 0) blocks.push(sectionBlock(rest));
  return blocks;
}

/**
 * Draws a table as an aligned monospace code block, with cell formatting taken out.
 *
 * @param table - Parsed table
 * @returns A fenced code block
 */
export function renderTableAsCodeBlock(table: MarkdownTable): string {
  const align = columnAlignment(table);
  const plain = [table.header, ...table.rows].map((row) => row.map(plainCellText));
  const widths = table.header.map((_, column) =>
    Math.max(1, ...plain.map((row) => charLength(row[column] ?? ""))),
  );
  const line = (row: string[]): string =>
    row
      .map((cell, column) => pad(cell, widths[column] ?? 0, align[column] ?? "left"))
      .join(" | ")
      .trimEnd();
  const [header = [], ...rows] = plain;
  const rule = widths.map((width) => "-".repeat(width)).join("-+-");
  return ["```", line(header), rule, ...rows.map(line), "```"].join("\n");
}

/**
 * Whether a Slack error means the blocks were refused, so the text alone may still post.
 *
 * @param error - The `error` field of a failed Slack call
 */
export function isSlackBlocksError(error: string | undefined): boolean {
  if (error === undefined) return false;
  return error === "msg_too_long" || /block/iu.test(error);
}

function tableMessageBlocks(segments: readonly MarkdownSegment[]): SlackBlock[] | undefined {
  const blocks: SlackBlock[] = [];
  let pending: string[] = [];
  let cellChars = 0;
  let converted = false;
  for (const segment of segments) {
    if (segment.kind === "text") {
      pending.push(toSlackMrkdwn(segment.text));
      continue;
    }
    const chars = tableCellChars(segment.table);
    if (!fitsTableBlock(segment.table) || cellChars + chars > MAX_TABLE_CELL_CHARS) {
      pending.push(renderTableAsCodeBlock(segment.table));
      continue;
    }
    cellChars += chars;
    converted = true;
    blocks.push(...slackSectionBlocks(pending.join("\n")), tableBlock(segment.table));
    pending = [];
  }
  blocks.push(...slackSectionBlocks(pending.join("\n")));
  return converted ? blocks : undefined;
}

function fitsTableBlock(table: MarkdownTable): boolean {
  return table.header.length <= MAX_TABLE_COLUMNS && table.rows.length + 1 <= MAX_TABLE_ROWS;
}

function tableCellChars(table: MarkdownTable): number {
  return [table.header, ...table.rows].reduce(
    (total, row) => total + row.reduce((sum, cell) => sum + charLength(cell), 0),
    0,
  );
}

function tableBlock(table: MarkdownTable): SlackBlock {
  const align = columnAlignment(table);
  const wrapped = widestTextColumn(table);
  const settings = table.header.map((_, column) => {
    const setting: Record<string, unknown> = {};
    const columnAlign = align[column];
    if (columnAlign !== undefined) setting["align"] = columnAlign;
    if (column === wrapped) setting["is_wrapped"] = true;
    return setting;
  });
  const rows = [table.header, ...table.rows].map((row) => row.map(tableCell));
  return settings.some((setting) => Object.keys(setting).length > 0)
    ? { type: "table", column_settings: settings, rows }
    : { type: "table", rows };
}

/** Explicit separator alignment wins; a column of numbers aligns right. */
function columnAlignment(table: MarkdownTable): (ColumnAlign | undefined)[] {
  return table.header.map((_, column) => {
    const explicit = table.align[column];
    if (explicit !== undefined) return explicit;
    return isNumericColumn(table.rows.map((row) => row[column] ?? "")) ? "right" : undefined;
  });
}

/** The column with the longest text, numbers aside. Only that one wraps. */
function widestTextColumn(table: MarkdownTable): number | undefined {
  let widest: number | undefined;
  let widestLength = -1;
  table.header.forEach((_, column) => {
    if (isNumericColumn(table.rows.map((row) => row[column] ?? ""))) return;
    const length = Math.max(
      ...[table.header, ...table.rows].map((row) => charLength(plainCellText(row[column] ?? ""))),
    );
    if (length > widestLength) {
      widest = column;
      widestLength = length;
    }
  });
  return widest;
}

const NUMBER_CELL =
  /^[+-]?(?:[A-Z]{0,3}\$|[€£¥])?\s?[+-]?\d[\d.,]*(?:\s?(?:%|pp|x|[kKmMbB]|mi|mil|bi|tri|mm|bn))?$/u;
const EMPTY_NUMBER_CELL = /^(?:—|–|-)?$/u;

function isNumericColumn(cells: readonly string[]): boolean {
  const values = cells.map((cell) => plainCellText(cell).trim());
  const numbers = values.filter((value) => !EMPTY_NUMBER_CELL.test(value));
  return numbers.length > 0 && numbers.every((value) => NUMBER_CELL.test(value));
}

function sectionBlock(text: string): SlackBlock {
  return { type: "section", text: { type: "mrkdwn", text } };
}

function sectionCut(text: string, limit: number): number {
  const paragraph = text.lastIndexOf("\n\n", limit);
  if (paragraph > 0) return paragraph;
  const line = text.lastIndexOf("\n", limit);
  return line > 0 ? line : limit;
}

function countFences(text: string): number {
  return text.split("```").length - 1;
}

function trimNewlines(text: string): string {
  return text.replace(/^\n+|\n+$/gu, "");
}

function fenceMarker(line: string): string | undefined {
  return /^\s{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
}

/** The open fence after this line: opened, kept, or closed by a run at least as long. */
function nextFence(
  open: string | undefined,
  line: string,
  marker: string | undefined,
): string | undefined {
  if (open === undefined) {
    // "```code```" on one line opens nothing.
    if (marker === undefined || line.trim().slice(marker.length).includes(marker)) return undefined;
    return marker;
  }
  const closing = new RegExp(`^\\s{0,3}${open[0] === "`" ? "`" : "~"}{${open.length},}\\s*$`, "u");
  return closing.test(line) ? undefined : open;
}

/** Info strings a table-only fenced block may carry. */
const TABLE_FENCE_INFO = new Set(["", "md", "markdown", "table", "text"]);

/**
 * A fenced block whose whole body is one pipe table, read as that table.
 *
 * @returns The table and the line after the closing fence, or `undefined` for any other block
 */
function readFencedTable(
  lines: readonly string[],
  start: number,
  marker: string,
): { table: MarkdownTable; end: number } | undefined {
  const opening = lines[start] ?? "";
  if (nextFence(undefined, opening, marker) === undefined) return undefined;
  const info = opening.trim().slice(marker.length).trim().toLowerCase();
  if (!TABLE_FENCE_INFO.has(info)) return undefined;
  let close = start + 1;
  while (close < lines.length && nextFence(marker, lines[close] ?? "", undefined) !== undefined) {
    close += 1;
  }
  if (close >= lines.length) return undefined;
  const body = lines.slice(start + 1, close).filter((line) => line.trim().length > 0);
  const table = readGrid(body);
  return table === undefined ? undefined : { table, end: close + 1 };
}

/**
 * Lines that are all pipe rows of one width, with or without a separator as the second line.
 *
 * @returns The table, or `undefined` when a line is not a row, widths differ, or a row looks like
 *   a broken separator
 */
function readGrid(lines: readonly string[]): MarkdownTable | undefined {
  if (lines.length < 2) return undefined;
  const header = splitRow(lines[0] ?? "");
  if (header === undefined || header.length < 2) return undefined;
  const align = parseSeparator(lines[1] ?? "");
  const bodyStart = align !== undefined && align.length === header.length ? 2 : 1;
  const rows: string[][] = [];
  for (const line of lines.slice(bodyStart)) {
    const row = splitRow(line);
    if (row === undefined || row.length !== header.length) return undefined;
    if (row.some((cell) => /^:?-+:?$/u.test(cell))) return undefined;
    rows.push(row);
  }
  if (rows.length === 0) return undefined;
  return {
    header,
    align: bodyStart === 2 && align !== undefined ? align : header.map(() => undefined),
    rows,
  };
}

/** Three or more consecutive pipe rows of one width, with no separator row. */
function readSeparatorlessTable(
  lines: readonly string[],
  start: number,
): { table: MarkdownTable; end: number } | undefined {
  let end = start;
  while (end < lines.length) {
    const line = lines[end] ?? "";
    if (line.trim().length === 0 || fenceMarker(line) !== undefined) break;
    if (splitRow(line) === undefined) break;
    end += 1;
  }
  if (end - start < 3) return undefined;
  const table = readGrid(lines.slice(start, end));
  return table === undefined ? undefined : { table, end };
}

function readTable(
  lines: readonly string[],
  start: number,
): { table: MarkdownTable; end: number } | undefined {
  const header = splitRow(lines[start] ?? "");
  const align = parseSeparator(lines[start + 1] ?? "");
  if (header === undefined) return undefined;
  if (align === undefined) {
    if (/^\s*\|?\s*:?-+:?\s*\|/u.test(lines[start + 1] ?? "")) return undefined;
    return readSeparatorlessTable(lines, start);
  }
  if (header.length !== align.length) return undefined;
  const rows: string[][] = [];
  let end = start + 2;
  while (end < lines.length) {
    const line = lines[end] ?? "";
    if (line.trim().length === 0 || fenceMarker(line) !== undefined) break;
    const row = splitRow(line);
    if (row === undefined) break;
    rows.push(header.map((_, column) => row[column] ?? ""));
    end += 1;
  }
  return { table: { header, align, rows }, end };
}

function parseSeparator(line: string): (ColumnAlign | undefined)[] | undefined {
  const cells = splitRow(line);
  if (cells === undefined) return undefined;
  const align: (ColumnAlign | undefined)[] = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/u.test(cell)) return undefined;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) align.push("center");
    else if (right) align.push("right");
    else if (left) align.push("left");
    else align.push(undefined);
  }
  return align;
}

/** A Slack `<…>` token: mention, channel, special mention or link. Its pipe splits no cell. */
const SLACK_TOKEN = /^<(?:[@#!]|[a-z][a-z0-9+.-]*:)[^<>\n]*>/iu;

/**
 * Splits one row on unescaped pipes. `\|` stays a pipe in the cell; leading and trailing
 * pipes are optional.
 *
 * @returns The trimmed cells, or `undefined` for a line with no cell separator
 */
function splitRow(line: string): string[] | undefined {
  const trimmed = line.trim();
  const cells: string[] = [];
  let cell = "";
  let pipes = 0;
  let index = 0;
  while (index < trimmed.length) {
    const char = trimmed[index] ?? "";
    if (char === "\\" && trimmed[index + 1] === "|") {
      cell += "|";
      index += 2;
      continue;
    }
    const token = char === "<" ? SLACK_TOKEN.exec(trimmed.slice(index))?.[0] : undefined;
    if (token !== undefined) {
      cell += token;
      index += token.length;
      continue;
    }
    if (char === "|") {
      cells.push(cell);
      cell = "";
      pipes += 1;
    } else {
      cell += char;
    }
    index += 1;
  }
  cells.push(cell);
  if (pipes === 0) return undefined;
  if (trimmed.startsWith("|")) cells.shift();
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|") && cells.length > 1) cells.pop();
  return cells.map((value) => value.trim());
}

/**
 * Inline spans a table cell understands. Bold is `**x**`, `__x__` or Slack's `*x*`; italic is
 * `_x_` between non-word characters, so `snake_case` stays plain.
 */
const INLINE =
  /`(?<code>[^`]+)`|\[(?<mdLabel>[^\]]+)\]\((?<mdUrl>(?:https?:\/\/|mailto:)[^)\s]+)\)|<(?<angle>(?:[@#!]|[a-z][a-z0-9+.-]*:)[^<>\n]*)>|\*\*(?<bold>[^*]+?)\*\*|__(?<boldUnderscore>[^_]+?)__|(?<![\w*])\*(?<slackBold>[^*\s](?:[^*]*?[^*\s])?)\*(?![\w*])|(?<![\w_])_(?<italic>[^_\s](?:[^_]*?[^_\s])?)_(?![\w_])|~~(?<strike>[^~]+?)~~|(?<![\w~])~(?<slackStrike>[^~\s](?:[^~]*?[^~\s])?)~(?![\w~])/giu;

function tableCell(cell: string): SlackBlock {
  const elements = richElements(cell);
  if (elements.every((element) => element["type"] === "text" && element["style"] === undefined)) {
    const text = elements.map((element) => String(element["text"])).join("");
    return { type: "raw_text", text: text.length === 0 ? " " : text };
  }
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements }] };
}

function richElements(cell: string): SlackBlock[] {
  const elements: SlackBlock[] = [];
  let last = 0;
  for (const match of cell.matchAll(INLINE)) {
    const start = match.index;
    if (start > last) elements.push({ type: "text", text: cell.slice(last, start) });
    elements.push(inlineElement(match.groups ?? {}, match[0]));
    last = start + match[0].length;
  }
  if (last < cell.length) elements.push({ type: "text", text: cell.slice(last) });
  return elements;
}

function inlineElement(groups: Record<string, string | undefined>, source: string): SlackBlock {
  const styled = (text: string, style: string): SlackBlock => ({
    type: "text",
    text,
    style: { [style]: true },
  });
  if (groups["code"] !== undefined) return styled(groups["code"], "code");
  if (groups["mdUrl"] !== undefined) {
    return { type: "link", url: groups["mdUrl"], text: groups["mdLabel"] ?? groups["mdUrl"] };
  }
  if (groups["angle"] !== undefined) return angleElement(groups["angle"], source);
  const bold = groups["bold"] ?? groups["boldUnderscore"] ?? groups["slackBold"];
  if (bold !== undefined) return styled(bold, "bold");
  if (groups["italic"] !== undefined) return styled(groups["italic"], "italic");
  const strike = groups["strike"] ?? groups["slackStrike"];
  if (strike !== undefined) return styled(strike, "strike");
  return { type: "text", text: source };
}

/** `<@U…>`, `<#C…>`, `<!subteam^S…>`, `<!here>` and `<url|label>`. Anything else stays text. */
function angleElement(inner: string, source: string): SlackBlock {
  const bar = inner.indexOf("|");
  const target = bar === -1 ? inner : inner.slice(0, bar);
  const label = bar === -1 ? undefined : inner.slice(bar + 1);
  if (/^@[UW][A-Z0-9]+$/u.test(target)) return { type: "user", user_id: target.slice(1) };
  if (/^#C[A-Z0-9]+$/u.test(target)) return { type: "channel", channel_id: target.slice(1) };
  const group = /^!subteam\^(S[A-Z0-9]+)$/u.exec(target)?.[1];
  if (group !== undefined) return { type: "usergroup", usergroup_id: group };
  const broadcast = /^!(here|channel|everyone)$/u.exec(target)?.[1];
  if (broadcast !== undefined) return { type: "broadcast", range: broadcast };
  if (/^(?:https?:\/\/|mailto:)/iu.test(target)) {
    return label === undefined
      ? { type: "link", url: target }
      : { type: "link", url: target, text: label };
  }
  return { type: "text", text: source };
}

/** Cell text with formatting marks and link targets taken out, for the code-block table. */
function plainCellText(cell: string): string {
  return richElements(cell)
    .map((element) => {
      if (element["type"] === "link") return String(element["text"] ?? element["url"]);
      if (element["type"] === "text") return String(element["text"]);
      return cellSource(element);
    })
    .join("");
}

function cellSource(element: SlackBlock): string {
  if (element["type"] === "user") return `<@${String(element["user_id"])}>`;
  if (element["type"] === "channel") return `<#${String(element["channel_id"])}>`;
  if (element["type"] === "usergroup") return `<!subteam^${String(element["usergroup_id"])}>`;
  return `<!${String(element["range"])}>`;
}

const graphemes = new Intl.Segmenter();

/** Length in user-perceived characters, so an emoji or accented letter pads as one. */
function charLength(text: string): number {
  return Array.from(graphemes.segment(text)).length;
}

function pad(text: string, width: number, align: ColumnAlign): string {
  const gap = Math.max(0, width - charLength(text));
  if (align === "right") return `${" ".repeat(gap)}${text}`;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    return `${" ".repeat(left)}${text}${" ".repeat(gap - left)}`;
  }
  return `${text}${" ".repeat(gap)}`;
}
