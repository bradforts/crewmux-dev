import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { checkAndSync, FeatureInput, issueReceipt, registerJsonTool, RespondInput, respondAs, type ServerEnv } from "./common.js";

export function createDatabaseServer(env: ServerEnv): McpServer {
  const server = new McpServer({ name: "database", version: "1.0.0" });
  registerJsonTool(server, "db_spec_audit", "Run the database-scope checks on a feature's spec (waivers applied) and refresh its negotiation file.", FeatureInput, ({ feature }) => checkAndSync(env, feature, "database"));
  registerJsonTool(server, "db_spec_receipt", "Re-run the database checks and record the database receipt (clean only without open BLOCKER/MAJOR findings).", FeatureInput, ({ feature }) => {
    const { receipt, findings } = issueReceipt(env, feature, "database");
    return { verdict: receipt.verdict, receiptId: receipt.id, findings };
  });
  registerJsonTool(server, "db_negotiation_respond", "Answer one negotiation ticket as the database auditor (choice A/B/C… or KEEP).", RespondInput, (i) => respondAs(env, "database", i));
  return server;
}
