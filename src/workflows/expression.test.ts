import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  parseExpression,
  renderExecutionTemplate,
  renderExpressionTemplate,
} from "./expression.js";

describe("workflow expression context", () => {
  it("keeps the triggering prompt and ambient context as distinct merge values", () => {
    const context = {
      prompt: "the triggering body",
      context: { slack: { thread: { messages: [{ content: "earlier" }] } } },
      inputs: {},
      steps: {},
      values: {},
    };

    assert.equal(renderExpressionTemplate("${{ paseo.prompt }}", context), "the triggering body");
    assert.equal(
      renderExpressionTemplate("${{ paseo.context }}", context),
      JSON.stringify(context.context),
    );
    assert.deepEqual(parseExpression("${{ paseo.context }}"), {
      kind: "path",
      value: { namespace: "paseo", path: "context" },
    });
  });

  it("renders the stable execution ID without provider context", () => {
    assert.equal(
      renderExecutionTemplate(
        "trigger-${{ paseo.execution.id }}",
        "64ae56ff-281c-4c5f-bf5c-d572f125c702",
      ),
      "trigger-64ae56ff-281c-4c5f-bf5c-d572f125c702",
    );
  });

  it("exposes the burst marker on a burst run and null otherwise", () => {
    const burst = { events: 5, since: "2026-12-23T12:00:00.000Z" };
    const base = {
      prompt: "",
      context: null,
      inputs: {},
      steps: {},
      values: {},
    };
    const burstContext = { ...base, burst };
    assert.deepEqual(parseExpression("${{ paseo.burst }}"), {
      kind: "path",
      value: { namespace: "paseo", path: "burst" },
    });
    assert.equal(
      renderExpressionTemplate("${{ paseo.burst }}", burstContext),
      JSON.stringify(burst),
    );
    assert.equal(renderExpressionTemplate("${{ paseo.burst.events }}", burstContext), "5");
    assert.equal(
      renderExpressionTemplate("${{ paseo.burst.since }}", burstContext),
      "2026-12-23T12:00:00.000Z",
    );
    assert.equal(renderExpressionTemplate("${{ paseo.burst }}", base), "null");
    assert.equal(renderExpressionTemplate("${{ paseo.burst.events }}", base), "null");
    assert.equal(renderExpressionTemplate("${{ paseo.burst.since }}", base), "null");
    assert.equal(renderExpressionTemplate("${{ paseo.burst }}", { ...base, burst: null }), "null");
  });
});
