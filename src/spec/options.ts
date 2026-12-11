import type { FindingCode } from "./types.js";

const FIX = ["fix the spec as described"];

/** Resolution choices offered to the human for each finding code. */
export const OPTIONS: Record<FindingCode, string[]> = {
  SPEC_PARSE_ERROR: FIX,
  STEP_WITHOUT_API: FIX,
  UNKNOWN_API_REF: FIX,
  FLOW_CYCLE: FIX,
  UNREACHABLE_STEP: FIX,
  API_SUMMARY_DRIFT: ["sync the summary table to the api blocks"],
  UNKNOWN_COLLECTION: FIX,
  EXTRA_PAYLOAD_FIELD: ["add the field to the collection", "remove it from the API", "mark it transient (not stored)"],
  MISSING_REQUIRED_DB_FIELD: ["add it to the request", "give it a default in db-relationship.md", "say how the server generates it"],
  UNBACKED_RESPONSE_FIELD: ["add the field to the collection", "mark it computed/joined in flow.md"],
  TYPE_OR_CARDINALITY_MISMATCH: ["change the DB type", "change the API type"],
  DANGLING_REF: FIX,
  ORPHAN_ON_DELETE: ["set onDelete on the referencing field"],
  REF_WITHOUT_INDEX: FIX,
  MISSING_ID: FIX,
};
