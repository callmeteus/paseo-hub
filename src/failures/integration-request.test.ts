import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  IntegrationRequestFailure,
  integrationFailureDetail,
  integrationRequestDiagnostic,
  integrationRequestFailureReason,
  readIntegrationRequestFailureReason,
} from "./integration-request.js";

describe("integration request failures", () => {
  it("round-trips the facts a person and the log need", () => {
    const reason = integrationRequestFailureReason({
      provider: "github",
      operation: "github.installation_token.mint",
      status: 422,
      message: "There is at least one repository that does not exist",
      repositories: ["acme/app"],
    });

    assert.deepEqual(readIntegrationRequestFailureReason(reason), {
      provider: "github",
      operation: "github.installation_token.mint",
      status: 422,
      message: "There is at least one repository that does not exist",
      repositories: ["acme/app"],
    });
  });

  it("keeps token-shaped text out of the reason and the log", () => {
    const detail = integrationFailureDetail(
      "github",
      "github.app_bot_identity.read",
      Object.assign(new Error("bad credential ghs_abcdefghijklmnopqrstuvwx"), { status: 401 }),
    );

    assert.equal(detail.message, "bad credential [redacted]");
    assert.doesNotMatch(integrationRequestFailureReason(detail), /ghs_/u);
    assert.doesNotMatch(JSON.stringify(integrationRequestDiagnostic(detail)), /ghs_/u);
  });

  it("describes the cause for the failure log without the reason's JSON", () => {
    const detail = {
      provider: "github" as const,
      operation: "github.app_bot_identity.read" as const,
      status: 404,
      message: "Not Found",
      repositories: ["acme/app"],
    };

    assert.deepEqual(integrationRequestDiagnostic(detail), {
      provider: "github",
      operation: "github.app_bot_identity.read",
      status: 404,
      message: "Not Found",
      repositories: ["acme/app"],
    });
    assert.ok(new IntegrationRequestFailure(detail) instanceof Error);
    assert.equal(new IntegrationRequestFailure(detail).code, "integration_request_failed");
  });

  it("ignores any other failure reason", () => {
    for (const reason of ["internal", "timeout", '{"error":"mcp_preflight"}', "{"]) {
      assert.equal(readIntegrationRequestFailureReason(reason), undefined);
    }
  });
});
