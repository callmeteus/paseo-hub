import { createFileRoute } from "@tanstack/react-router";
import { getApplication } from "../../../../server/runtime.js";

/**
 * Runs one output of a live execution by its declared type.
 *
 * This is the door for a background process the run started — a follow script, a
 * watcher — to move a stage on the run's own card without waking the model. The
 * bearer token is the execution-scoped completion token the Hub already gives the
 * agent, so the call can only reach the outputs that run was allowed to use.
 *
 * The type travels in the path because it is part of the output's identity
 * (`slack.agent.stage`, an authored reply, …), not a free-form tool name.
 */
export const Route = createFileRoute("/agent-executions/$executionId/outputs/$outputType")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const path = new URL(request.url).pathname.split("/");
        return (await getApplication()).operations.handleExecutionOutput(
          request,
          path[2] ?? "",
          decodeURIComponent(path[4] ?? ""),
        );
      },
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
