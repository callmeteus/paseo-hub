import { createFileRoute } from "@tanstack/react-router";
import { getApplication } from "../../../server/runtime.js";

/**
 * Renewed GitHub token door for a running execution whose step set `github.renew`.
 *
 * The Git credential helper calls it with the execution-scoped completion token the agent
 * already carries. `Accept: text/plain` returns the bare token; otherwise
 * `{ token, expiresAt }`.
 */
export const Route = createFileRoute("/agent-executions/$executionId/github-token")({
  server: {
    handlers: {
      POST: async ({ request }) =>
        (await getApplication()).operations.handleExecutionGitHubToken(
          request,
          new URL(request.url).pathname.split("/")[2] ?? "",
        ),
      GET: methodNotAllowed,
      PUT: methodNotAllowed,
      DELETE: methodNotAllowed,
    },
  },
});

function methodNotAllowed(): Response {
  return Response.json(
    { error: "method_not_allowed" },
    { status: 405, headers: { Allow: "POST" } },
  );
}
