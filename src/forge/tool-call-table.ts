// Which local models were run against the tool-call test: the same rows as `src/tool-call-table.ts`
// of the desktop app, where the test is described (`docs/local-tool-calls.md`).
// A row is added only after a real run of that exact model; none has been run yet.
export type ToolCallRun = {
  model: string;    // Ollama name and tag
  digest: string;   // digest of the run weights, as /api/tags reports it
  runtime: string;  // Ollama version of the run
  testedOn: string; // YYYY-MM-DD
  result: "passed" | "failed";
};

export const TOOL_CALL_TABLE: readonly ToolCallRun[] = [];
