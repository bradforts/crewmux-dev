export type Scalar = "string" | "number" | "int" | "bool" | "date" | "objectId" | "decimal" | "any";
export type FieldType =
  | { kind: "scalar"; name: Scalar }
  | { kind: "ref"; collection: string }
  | { kind: "object"; fields: Record<string, Field> }
  | { kind: "array"; of: FieldType }
  | { kind: "computed"; expr: string }
  | { kind: "joined"; collection: string; field: string }
  | { kind: "transient" };
export interface Field {
  type: FieldType;
  required: boolean;
  nullable: boolean;
  default?: string;
  onDelete?: "cascade" | "restrict" | "nullify" | "keep";
  line: number;
}
export type Op = "create" | "read" | "update" | "delete" | "list";
export interface SideEffect {
  collection: string;
  op: Op;
  fields: string[];
}
export interface ApiBlock {
  id: string;
  method: string;
  path: string;
  collection: string;
  op: Op;
  params: Record<string, Field>;
  query: Record<string, Field>;
  request: Record<string, Field>;
  response: Record<string, Field>;
  sideEffects: SideEffect[];
  line: number;
}
export interface StepBlock {
  id: string;
  after: string[];
  uses: string[];
  touchesData: boolean;
  line: number;
}
export interface SummaryRow {
  id: string;
  method: string;
  path: string;
  line: number;
}
export interface IndexDef {
  keys: Record<string, 1 | -1>;
  unique?: boolean;
}
export interface CollectionBlock {
  name: string;
  fields: Record<string, Field>;
  indexes: IndexDef[];
  line: number;
}
export type Severity = "BLOCKER" | "MAJOR" | "MINOR";
export type FindingCode =
  | "SPEC_PARSE_ERROR"
  | "STEP_WITHOUT_API"
  | "UNKNOWN_API_REF"
  | "FLOW_CYCLE"
  | "UNREACHABLE_STEP"
  | "API_SUMMARY_DRIFT"
  | "UNKNOWN_COLLECTION"
  | "EXTRA_PAYLOAD_FIELD"
  | "MISSING_REQUIRED_DB_FIELD"
  | "UNBACKED_RESPONSE_FIELD"
  | "TYPE_OR_CARDINALITY_MISMATCH"
  | "DANGLING_REF"
  | "ORPHAN_ON_DELETE"
  | "REF_WITHOUT_INDEX"
  | "MISSING_ID";
export type Owner = "taskflow" | "database" | "cross" | "both";
export interface Evidence {
  file: string;
  line: number;
}
export interface Finding {
  code: FindingCode;
  severity: Severity;
  owner: Owner;
  path: string;
  message: string;
  evidence: Evidence[];
  options: string[];
}
export interface FlowSpec {
  file: string;
  apis: ApiBlock[];
  steps: StepBlock[];
  summary?: SummaryRow[];
  errors: Finding[];
}
export interface DbSpec {
  file: string;
  collections: CollectionBlock[];
  errors: Finding[];
}
