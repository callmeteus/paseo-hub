import {
  ExpressionSyntaxError,
  parseExpression,
  type Expression,
} from "../workflows/expression.js";

/**
 * Turns approver entries into the concrete list stored on the compiled trigger.
 *
 * A string or a list may be `${{ values.NAME }}`. A list value becomes one entry
 * per item, and text around that expression is kept. Anything else is copied.
 * A missing name, a cycle, or a value that is not a string or a list of strings
 * fails here, before a card can treat the template as a person.
 *
 * @param source - Authored `approvers` field
 * @param values - Values already compiled for this trigger
 * @returns One concrete entry per person, plugin reference, or `*`
 */
export function expandApproverSource(
  source: string | readonly string[],
  values: Readonly<Record<string, Expression>>,
): string[] {
  const entries = typeof source === "string" ? [source] : [...source];
  const expanded = entries.flatMap((entry) => expandApproverEntry(entry, values));
  if (expanded.length === 0) {
    throw new Error("elicitation.approvers resolved to an empty list");
  }
  return expanded;
}

type Piece = { kind: "text"; text: string } | { kind: "value"; name: string };

function expandApproverEntry(
  entry: string,
  values: Readonly<Record<string, Expression>>,
): string[] {
  if (!entry.includes("${{")) return [entry];
  const pieces = templatePieces(entry);
  const strings = new Map<string, string>();
  let list: { name: string; items: readonly string[] } | undefined;
  const visiting = new Set<string>();
  for (const piece of pieces) {
    if (piece.kind !== "value" || strings.has(piece.name) || list?.name === piece.name) continue;
    const resolved = approverStrings(declaredLiteral(piece.name, values, visiting), piece.name);
    if (resolved.list) {
      if (list !== undefined) {
        throw new Error("elicitation.approvers can expand only one list in an entry");
      }
      list = { name: piece.name, items: resolved.items };
      continue;
    }
    strings.set(piece.name, resolved.items[0] ?? "");
  }
  if (list !== undefined) {
    return list.items.map((item) => renderEntry(pieces, strings, list.name, item));
  }
  return [renderEntry(pieces, strings, undefined, undefined)];
}

function templatePieces(entry: string): Piece[] {
  const pieces: Piece[] = [];
  let cursor = 0;
  while (cursor < entry.length) {
    const start = entry.indexOf("${{", cursor);
    if (start < 0) {
      pieces.push({ kind: "text", text: entry.slice(cursor) });
      break;
    }
    if (start > cursor) pieces.push({ kind: "text", text: entry.slice(cursor, start) });
    const end = entry.indexOf("}}", start + 3);
    if (end < 0) throw new Error("elicitation.approvers uses an unterminated expression");
    pieces.push({ kind: "value", name: valueReference(entry.slice(start + 3, end)) });
    cursor = end + 2;
  }
  return pieces;
}

function valueReference(inner: string): string {
  let expression: Expression;
  try {
    expression = parseExpression(inner);
  } catch (error) {
    if (error instanceof ExpressionSyntaxError) {
      throw new Error(`elicitation.approvers ${error.message}`, { cause: error });
    }
    throw error;
  }
  if (expression.kind !== "path" || expression.value.namespace !== "values") {
    throw new Error(`elicitation.approvers can only reference values, not ${inner.trim()}`);
  }
  return expression.value.name;
}

function declaredLiteral(
  name: string,
  values: Readonly<Record<string, Expression>>,
  visiting: Set<string>,
): unknown {
  if (visiting.has(name)) throw new Error(`value dependency cycle includes ${name}`);
  const expression = values[name];
  if (expression === undefined) {
    throw new Error(`elicitation.approvers references undeclared value ${name}`);
  }
  visiting.add(name);
  try {
    return literalFromExpression(expression, values, visiting);
  } finally {
    visiting.delete(name);
  }
}

function literalFromExpression(
  expression: Expression,
  values: Readonly<Record<string, Expression>>,
  visiting: Set<string>,
): unknown {
  if (expression.kind === "literal") return expression.value;
  if (expression.kind === "path" && expression.value.namespace === "values") {
    return declaredLiteral(expression.value.name, values, visiting);
  }
  throw new Error("elicitation.approvers can only use values that are strings or lists of strings");
}

function approverStrings(
  value: unknown,
  name: string,
): { list: boolean; items: readonly string[] } {
  if (typeof value === "string") {
    if (value.length === 0) throw new Error(`value ${name} must not be empty`);
    return { list: false, items: [value] };
  }
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === "string" && item.length > 0)
  ) {
    return { list: true, items: value };
  }
  throw new Error(`value ${name} must be a string or a list of strings to use in approvers`);
}

function renderEntry(
  pieces: readonly Piece[],
  strings: ReadonlyMap<string, string>,
  listName: string | undefined,
  listItem: string | undefined,
): string {
  let result = "";
  for (const piece of pieces) {
    if (piece.kind === "text") {
      result += piece.text;
      continue;
    }
    result += piece.name === listName ? (listItem ?? "") : (strings.get(piece.name) ?? "");
  }
  if (result.length === 0) throw new Error("elicitation.approvers resolved to an empty entry");
  return result;
}
