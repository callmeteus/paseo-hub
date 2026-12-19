import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  buildSlackMessage,
  isSlackBlocksError,
  renderTableAsCodeBlock,
  slackContentBlocks,
  slackSectionBlocks,
  splitMarkdownTables,
} from "./tables.js";

function tables(markdown: string) {
  return splitMarkdownTables(markdown).flatMap((segment) =>
    segment.kind === "table" ? [segment.table] : [],
  );
}

function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function rowsOf(block: Record<string, unknown> | undefined): unknown[][] {
  const rows = block?.["rows"];
  assert.ok(isList(rows));
  return rows.map((row) => {
    assert.ok(isList(row));
    return row;
  });
}

function sectionText(block: Record<string, unknown>): string {
  const text: unknown = block["text"];
  assert.ok(typeof text === "object" && text !== null && "text" in text);
  assert.ok(typeof text.text === "string");
  return text.text;
}

function raw(text: string) {
  return { type: "raw_text", text };
}

function rich(...elements: Record<string, unknown>[]) {
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements }] };
}

describe("splitMarkdownTables", () => {
  it("reads a table with outer pipes", () => {
    assert.deepEqual(tables("| Name | Count |\n| --- | --- |\n| a | 1 |\n| b | 2 |"), [
      {
        header: ["Name", "Count"],
        align: [undefined, undefined],
        rows: [
          ["a", "1"],
          ["b", "2"],
        ],
      },
    ]);
  });

  it("reads a table without outer pipes and with alignment colons", () => {
    assert.deepEqual(tables("Name | Mid | Count\n:--- | :---: | ---:\na | b | 1"), [
      {
        header: ["Name", "Mid", "Count"],
        align: ["left", "center", "right"],
        rows: [["a", "b", "1"]],
      },
    ]);
  });

  it("keeps an escaped pipe inside its cell", () => {
    assert.deepEqual(tables("| Expr | Meaning |\n|---|---|\n| a \\| b | either |")[0]?.rows, [
      ["a | b", "either"],
    ]);
  });

  it("keeps the pipe of a Slack link or mention inside its cell", () => {
    assert.deepEqual(
      tables("| Who | Link |\n|---|---|\n| <!subteam^S1|@ops> | <https://x.test|site> |")[0]?.rows,
      [["<!subteam^S1|@ops>", "<https://x.test|site>"]],
    );
  });

  it("pads short rows and drops cells past the header width", () => {
    assert.deepEqual(tables("| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |")[0]?.rows, [
      ["1", ""],
      ["1", "2"],
    ]);
  });

  it("reads a fenced block that holds only a pipe table as a table", () => {
    assert.deepEqual(tables("```\n| a | b |\n|---|---|\n| 1 | 2 |\n```"), [
      { header: ["a", "b"], align: [undefined, undefined], rows: [["1", "2"]] },
    ]);
    // What the agent actually sent: a fenced grid with no separator row.
    const agent = [
      "Resumo:",
      "",
      "```",
      "Prod.     | Alerta                 | Agora",
      "BZZ       | 5xx acima de 1%        | 0%",
      "GDV       | Redis serverless       | 6,4k conexões",
      "```",
      "",
      "Detalhe na thread.",
    ].join("\n");
    assert.deepEqual(splitMarkdownTables(agent), [
      { kind: "text", text: "Resumo:\n" },
      {
        kind: "table",
        table: {
          header: ["Prod.", "Alerta", "Agora"],
          align: [undefined, undefined, undefined],
          rows: [
            ["BZZ", "5xx acima de 1%", "0%"],
            ["GDV", "Redis serverless", "6,4k conexões"],
          ],
        },
      },
      { kind: "text", text: "\nDetalhe na thread." },
    ]);
    assert.equal(tables("~~~md\n| a | b |\n|---|---|\n| 1 | 2 |\n~~~").length, 1);
    assert.equal(tables("```inline```\n| a |\n|---|\n| 1 |").length, 1);
  });

  it("keeps code blocks that are not a pipe table as code", () => {
    const shell = "```bash\nps aux | grep node\nls | wc -l\n```";
    assert.deepEqual(splitMarkdownTables(shell), [{ kind: "text", text: shell }]);
    const mixed = "```\nnot | a\nplain line\n```";
    assert.deepEqual(splitMarkdownTables(mixed), [{ kind: "text", text: mixed }]);
    const oneLine = "```\na | b\n```";
    assert.deepEqual(splitMarkdownTables(oneLine), [{ kind: "text", text: oneLine }]);
    const unclosed = "```\n| a | b |\n| 1 | 2 |";
    assert.deepEqual(splitMarkdownTables(unclosed), [{ kind: "text", text: unclosed }]);
  });

  it("reads three or more aligned pipe lines without a separator as a table", () => {
    assert.deepEqual(tables("Prod. | Alerta\nBZZ | 5xx\nGDV | Redis"), [
      {
        header: ["Prod.", "Alerta"],
        align: [undefined, undefined],
        rows: [
          ["BZZ", "5xx"],
          ["GDV", "Redis"],
        ],
      },
    ]);
    assert.deepEqual(tables("a | b\nc | d"), []);
    assert.deepEqual(tables("a | b\nc | d | e\nf | g"), []);
  });

  it("does not read a table when the separator row is invalid or does not match the header", () => {
    assert.deepEqual(tables("| a | b |\n| -- | x |\n| 1 | 2 |"), []);
    assert.deepEqual(tables("| a | b |\n| --- |\n| 1 | 2 |"), []);
    assert.deepEqual(tables("a plain line\n---\nnot a table"), []);
  });

  it("keeps the text before, between and after tables in order", () => {
    const segments = splitMarkdownTables(
      "Intro\n\n| a |\n|---|\n| 1 |\n\nMiddle\n| b |\n|---|\n| 2 |\nOutro",
    );
    assert.deepEqual(
      segments.map((segment) => (segment.kind === "text" ? segment.text : "<table>")),
      ["Intro\n", "<table>", "\nMiddle", "<table>", "Outro"],
    );
  });
});

describe("buildSlackMessage", () => {
  it("leaves a message without tables as text only", () => {
    assert.deepEqual(buildSlackMessage("**Done** and [docs](https://x.test)"), {
      text: "*Done* and <https://x.test|docs>",
    });
  });

  it("sends text segments as sections and each table as a table block, in order", () => {
    const message = buildSlackMessage(
      "**Report**\n\n| Service | Status |\n|---|---|\n| api | ok |\n\nBetween\n\n| A |\n|---|\n| x |\n\nThe end",
    );
    assert.deepEqual(message.blocks, [
      { type: "section", text: { type: "mrkdwn", text: "*Report*" } },
      {
        type: "table",
        column_settings: [{ is_wrapped: true }, {}],
        rows: [
          [raw("Service"), raw("Status")],
          [raw("api"), raw("ok")],
        ],
      },
      { type: "section", text: { type: "mrkdwn", text: "Between" } },
      {
        type: "table",
        column_settings: [{ is_wrapped: true }],
        rows: [[raw("A")], [raw("x")]],
      },
      { type: "section", text: { type: "mrkdwn", text: "The end" } },
    ]);
  });

  it("puts every table in the fallback text as an aligned code block", () => {
    const message = buildSlackMessage(
      "**Report**\n| Item | Total |\n|---|---|\n| a | 1 |\n| bbb | 10,5 |",
    );
    assert.equal(
      message.text,
      "*Report*\n```\nItem | Total\n-----+------\na    |     1\nbbb  |  10,5\n```",
    );
  });

  it("aligns numeric columns right unless the separator says otherwise", () => {
    const message = buildSlackMessage(
      [
        "| Name | Money | Share | Left | Mixed |",
        "|---|---|---|:---|---|",
        "| a | US$ 1.234,56 | 12% | 3 | 4 |",
        "| b | R$ 1,65 mi | — | 5 | n/a |",
        "| c | -7 | 0,5% | 6 | 8 |",
      ].join("\n"),
    );
    const table = message.blocks?.[0];
    assert.deepEqual(table?.["column_settings"], [
      {},
      { align: "right" },
      { align: "right" },
      { align: "left" },
      { is_wrapped: true },
    ]);
  });

  it("wraps the widest text column", () => {
    const message = buildSlackMessage(
      "| Id | Note | Owner |\n|---|---|---|\n| 1 | a much longer note here | ana |",
    );
    assert.deepEqual(message.blocks?.[0]?.["column_settings"], [
      { align: "right" },
      { is_wrapped: true },
      {},
    ]);
  });

  it("turns formatted cells into rich text", () => {
    const message = buildSlackMessage(
      [
        "| Cell |",
        "|---|",
        "| **bold** and *also bold* |",
        "| _italic_ with `code` |",
        "| [docs](https://x.test/docs) |",
        "| <https://x.test|site> |",
        "| <@U123ABC> owns it |",
        "| <!subteam^S99|@ops> |",
        "| snake_case_name |",
      ].join("\n"),
    );
    const rows = rowsOf(message.blocks?.[0]);
    assert.deepEqual(
      rows.slice(1).map((row) => row[0]),
      [
        rich(
          { type: "text", text: "bold", style: { bold: true } },
          { type: "text", text: " and " },
          { type: "text", text: "also bold", style: { bold: true } },
        ),
        rich(
          { type: "text", text: "italic", style: { italic: true } },
          { type: "text", text: " with " },
          { type: "text", text: "code", style: { code: true } },
        ),
        rich({ type: "link", url: "https://x.test/docs", text: "docs" }),
        rich({ type: "link", url: "https://x.test", text: "site" }),
        rich({ type: "user", user_id: "U123ABC" }, { type: "text", text: " owns it" }),
        rich({ type: "usergroup", usergroup_id: "S99" }),
        raw("snake_case_name"),
      ],
    );
  });

  it("keeps a table past the Slack limits as a code block in the text", () => {
    const wide = `|${" c |".repeat(21)}\n|${"---|".repeat(21)}\n|${" 1 |".repeat(21)}`;
    const long = `| a |\n|---|\n${"| x |\n".repeat(100)}`;
    for (const markdown of [wide, long]) {
      const message = buildSlackMessage(markdown);
      assert.equal(message.blocks, undefined);
      assert.match(message.text, /^```\n/u);
    }
  });

  it("converts tables until the message reaches the shared 10,000 cell characters", () => {
    const big = `| a |\n|---|\n${`| ${"x".repeat(98)} |\n`.repeat(60)}`;
    const message = buildSlackMessage(`${big}\nbetween\n\n${big}`);
    const types = message.blocks?.map((block) => block["type"]) ?? [];
    assert.equal(types[0], "table");
    assert.deepEqual(new Set(types.slice(1)), new Set(["section"]));
    const sections = (message.blocks ?? []).slice(1).map(sectionText).join("\n");
    assert.match(sections, /^between\n```\n/u);
    assert.match(sections, new RegExp("x".repeat(98), "u"));
  });

  it("puts a single space in an empty cell", () => {
    const message = buildSlackMessage("| a | b |\n|---|---|\n| 1 | |");
    const rows = rowsOf(message.blocks?.[0]);
    assert.deepEqual(rows[1], [raw("1"), raw(" ")]);
  });
});

describe("slackSectionBlocks", () => {
  it("splits text past 3,000 characters at a paragraph boundary", () => {
    const first = "a".repeat(2_000);
    const second = "b".repeat(2_000);
    assert.deepEqual(slackSectionBlocks(`${first}\n\n${second}`), [
      { type: "section", text: { type: "mrkdwn", text: first } },
      { type: "section", text: { type: "mrkdwn", text: second } },
    ]);
  });

  it("closes and reopens a code block cut between sections", () => {
    const code = `\`\`\`\n${"line of code\n".repeat(400)}\`\`\``;
    const sections = slackSectionBlocks(code).map(sectionText);
    assert.ok(sections.length > 1);
    for (const text of sections) {
      assert.ok(text.length <= 3_000);
      assert.match(text, /^```\n/u);
      assert.match(text, /\n```$/u);
    }
  });
});

describe("slackContentBlocks", () => {
  it("gives the table blocks and a text-only variant of the same body", () => {
    const content = slackContentBlocks("Hi\n| a |\n|---|\n| 1 |");
    assert.deepEqual(
      content.blocks.map((block) => block["type"]),
      ["section", "table"],
    );
    assert.deepEqual(content.textOnlyBlocks, [
      { type: "section", text: { type: "mrkdwn", text: "Hi\n```\na\n-\n1\n```" } },
    ]);
  });

  it("has no text-only variant when nothing became a table", () => {
    const content = slackContentBlocks("Just **text**");
    assert.deepEqual(content, {
      text: "Just *text*",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "Just *text*" } }],
    });
  });
});

describe("renderTableAsCodeBlock", () => {
  it("pads columns and strips cell formatting", () => {
    assert.equal(
      renderTableAsCodeBlock({
        header: ["Name", "Mid", "N"],
        align: [undefined, "center", undefined],
        rows: [
          ["**api**", "x", "1"],
          ["[docs](https://x.test)", "yyy", "22"],
        ],
      }),
      "```\nName | Mid |  N\n-----+-----+---\napi  |  x  |  1\ndocs | yyy | 22\n```",
    );
  });
});

describe("isSlackBlocksError", () => {
  it("recognizes the errors Slack gives for refused blocks", () => {
    for (const error of [
      "invalid_blocks",
      "invalid_blocks_format",
      "msg_too_long",
      "too_many_blocks",
    ]) {
      assert.equal(isSlackBlocksError(error), true, error);
    }
    for (const error of ["channel_not_found", "ratelimited", undefined]) {
      assert.equal(isSlackBlocksError(error), false, String(error));
    }
  });
});
