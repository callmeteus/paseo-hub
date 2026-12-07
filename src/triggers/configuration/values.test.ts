import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import { isCompiledStaticStep } from "../../config/compiler.js";
import { composeLaunchPrompt } from "../../workflows/prompt-instructions.js";
import { compileTriggerDocument, parseTriggerDocument, TriggerDocumentError } from "./index.js";

const TARGET = `
  target:
    daemon: office
    cwd: /workspace
  agent:
    provider: codex
    mode: agent
`;

function document(body: string): string {
  return `
name: confirm
enabled: true
on:
  manual.run: {}
${body}`;
}

describe("trigger values", () => {
  it("interpolates a string and a list in the prompt and in an include", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "hub-values-"));
    try {
      await writeFile(
        path.join(directory, "rules.md"),
        "Confirm with ${{ values.operators }}.\n",
        "utf8",
      );
      const yaml = document(`
values:
  operators:
    - admins
  note: release carefully
run:
  target:
    daemon: office
    cwd: ${directory}
  agent:
    provider: codex
    mode: agent
  prompt:
    - text: "Note: \${{ values.note }}"
    - include: rules.md
  mcp_servers:
    tools:
      url: https://tools.example/mcp
      elicitation:
        approvers:
          - "example-group:\${{ values.operators }}"
          - "\${{ values.operators }}"
`);
      const compiled = compileTriggerDocument(yaml);
      const trigger = compiled.events[0];
      const step = trigger?.steps[0];
      if (trigger === undefined || step === undefined || isCompiledStaticStep(step)) {
        throw new Error("expected an agent step");
      }
      const composed = await composeLaunchPrompt({
        blocks: step.prompt,
        cwd: directory,
        context: {
          prompt: "",
          context: null,
          inputs: {},
          steps: {},
          values: trigger.values,
        },
      });
      assert.match(composed.prompt, /Note: release carefully/u);
      assert.match(composed.prompt, /Confirm with \["admins"\]\./u);
      const server = step.mcpServers?.["tools"];
      assert.ok(server !== undefined && "url" in server);
      assert.deepEqual(server.elicitation?.approvers, ["example-group:admins", "admins"]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("expands a values expression used as the whole approver list", () => {
    const compiled = compileTriggerDocument(
      document(`
values:
  confirmadores:
    - example-group:admins
    - U100
run:
${TARGET}
  prompt: Ask \${{ values.confirmadores }}
  mcp_servers:
    tools:
      url: https://tools.example/mcp
      elicitation:
        approvers: \${{ values.confirmadores }}
`),
    );
    const step = compiled.events[0]?.steps[0];
    if (step === undefined || isCompiledStaticStep(step)) throw new Error("expected an agent step");
    const server = step.mcpServers?.["tools"];
    assert.ok(server !== undefined && "url" in server);
    assert.deepEqual(server.elicitation?.approvers, ["example-group:admins", "U100"]);
  });

  it("rejects a prompt that names a value the document does not declare", () => {
    assert.throws(
      () =>
        compileTriggerDocument(
          document(`
run:
${TARGET}
  prompt: Ask \${{ values.missing }}
`),
        ),
      (error: unknown) => {
        assert.ok(error instanceof TriggerDocumentError);
        assert.match(error.message, /undeclared value missing/u);
        return true;
      },
    );
  });

  it("rejects an include that names a value the document does not declare", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "hub-values-missing-"));
    try {
      await writeFile(path.join(directory, "rules.md"), "Ask ${{ values.missing }}.\n", "utf8");
      const compiled = compileTriggerDocument(
        document(`
values:
  note: present
run:
  target:
    daemon: office
    cwd: ${directory}
  agent:
    provider: codex
    mode: agent
  prompt:
    - include: rules.md
`),
      );
      const trigger = compiled.events[0];
      const step = trigger?.steps[0];
      if (trigger === undefined || step === undefined || isCompiledStaticStep(step)) {
        throw new Error("expected an agent step");
      }
      await assert.rejects(
        () =>
          composeLaunchPrompt({
            blocks: step.prompt,
            cwd: directory,
            context: {
              prompt: "",
              context: null,
              inputs: {},
              steps: {},
              values: trigger.values,
            },
          }),
        /value missing is unavailable/u,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects an approver list that names a value the document does not declare", () => {
    assert.throws(
      () =>
        compileTriggerDocument(
          document(`
run:
${TARGET}
  prompt: Ask
  mcp_servers:
    tools:
      url: https://tools.example/mcp
      elicitation:
        approvers: \${{ values.missing }}
`),
        ),
      /elicitation\.approvers references undeclared value missing/u,
    );
  });

  it("rejects a value that is not a string or a list of strings, and a bad name", () => {
    assert.throws(
      () =>
        parseTriggerDocument(
          document(`
values:
  count: 1
run:
${TARGET}
  prompt: Ask
`),
        ),
      /value must be a non-empty string or a non-empty list of non-empty strings/u,
    );
    assert.throws(
      () =>
        parseTriggerDocument(
          document(`
values:
  Bad: admins
run:
${TARGET}
  prompt: Ask
`),
        ),
      /value name must start with a lowercase letter/u,
    );
  });
});
