import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractBlocks } from "../src/spec/blocks.js";
import { parseDb, parseFlow } from "../src/spec/parse.js";
import { parseField } from "../src/spec/type-lang.js";

const read = (p: string): string => readFileSync(join(import.meta.dirname, "fixtures/specs", p), "utf8");
const apiBlock = (extra: string): string => `# x\n\n\`\`\`api\nid: a\nmethod: POST\npath: /a\ncollection: c\nop: create\n${extra}\n\`\`\`\n`;

describe("spec parser", () => {
  it("parses the clean fixture", () => {
    const f = parseFlow(read("clean/flow.md"), "flow.md");
    expect(f.errors).toEqual([]);
    expect(f.apis.map((a) => a.id)).toEqual(["createTask", "listTasks", "deleteUser"]);
    expect(f.apis[0]!.request.assigneeId).toMatchObject({ type: { kind: "ref", collection: "users" }, required: true });
    expect(f.apis[0]!.sideEffects).toEqual([{ collection: "users", op: "update", fields: ["taskCount"] }]);
    expect(f.apis[2]!.params._id).toMatchObject({ type: { kind: "scalar", name: "objectId" }, required: true });
    expect(f.steps.map((s) => s.id)).toEqual(["create-task", "assign-task", "remove-user"]);
    expect(f.steps[1]).toMatchObject({ after: ["create-task"], uses: ["listTasks"], touchesData: true });
    expect(f.summary).toHaveLength(3);
    expect(f.summary![2]).toMatchObject({ id: "deleteUser", method: "DELETE", path: "/api/users/:id" });
  });

  it("parses the clean db fixture", () => {
    const d = parseDb(read("clean/db-relationship.md"), "db.md");
    expect(d.errors).toEqual([]);
    expect(d.collections.map((c) => c.name)).toEqual(["users", "tasks"]);
    expect(d.collections[1]!.indexes).toEqual([{ keys: { assigneeId: 1 } }]);
  });

  it("inline braces with array and ref", () => {
    const f = parseFlow(apiBlock("request: { tags: string[], owner: ref(users)!, items: { sku: string!, qty: int! }[] }"), "flow.md");
    expect(f.errors).toEqual([]);
    expect(f.apis[0]!.request.tags!.type).toEqual({ kind: "array", of: { kind: "scalar", name: "string" } });
    expect(f.apis[0]!.request.items!.type.kind).toBe("array");
  });

  it("parses CRLF file", () => {
    expect(parseFlow(read("clean/flow.md").replaceAll("\n", "\r\n"), "flow.md").errors).toEqual([]);
  });

  it("unknown key -> SPEC_PARSE_ERROR with fence line", () => {
    const f = parseFlow(apiBlock("bogus: 1"), "flow.md");
    expect(f.errors).toHaveLength(1);
    expect(f.errors[0]).toMatchObject({ code: "SPEC_PARSE_ERROR", severity: "BLOCKER", owner: "both" });
    expect(f.errors[0]!.evidence[0]).toEqual({ file: "flow.md", line: 3 });
  });

  it("computed() in a request -> SPEC_PARSE_ERROR", () => {
    const f = parseFlow(apiBlock("request: { n: computed(a+b) }"), "flow.md");
    expect(f.errors.map((e) => e.code)).toEqual(["SPEC_PARSE_ERROR"]);
  });

  it("db: onDelete and default parsed with own line", () => {
    const d = parseDb(read("clean/db-relationship.md"), "db.md");
    const tasks = d.collections[1]!;
    expect(tasks.fields.assigneeId).toMatchObject({ type: { kind: "ref", collection: "users" }, required: true, onDelete: "restrict" });
    expect(tasks.fields.createdAt).toMatchObject({ required: true, default: "now" });
    expect(tasks.fields.title!.line).toBe(read("clean/db-relationship.md").split("\n").findIndex((l) => l.includes("title:")) + 1);
  });

  it("Thai prose outside blocks is ignored", () => {
    const f = parseFlow(`สวัสดี\n\n\`\`\`ts\nid: not parsed\n\`\`\`\n\nข้อความ\n${apiBlock("")}`, "flow.md");
    expect(f.errors).toEqual([]);
    expect(f.apis.map((a) => a.id)).toEqual(["a"]);
  });

  it("duplicate ids, missing keys and unknown types are errors", () => {
    const dup = parseFlow(apiBlock("") + apiBlock(""), "flow.md");
    expect(dup.errors).toHaveLength(1);
    expect(parseFlow("```api\nid: a\n```\n", "f").errors).toHaveLength(1);
    expect(parseFlow(apiBlock("request: { a: strng! }"), "f").errors).toHaveLength(1);
  });

  it("uses the last matching summary table only", () => {
    const md = "| id | method | path |\n|--|--|--|\n| a | GET | /a |\n\ntext\n\n| ID | Method | Path |\n|--|--|--|\n| b | POST | /b |\n";
    expect(parseFlow(md, "f").summary).toEqual([{ id: "b", method: "POST", path: "/b", line: 9 }]);
    expect(parseFlow("no table", "f").summary).toBeUndefined();
  });

  it("extractBlocks reports fence lines", () => {
    expect(extractBlocks("a\n```step\nid: x\n```\n")).toEqual([{ lang: "step", text: "id: x", line: 2 }]);
  });

  it("parseField rejects bad input", () => {
    expect(parseField("ref(users)! onDelete=cascade", "api-request", 1)).toHaveProperty("error");
    expect(parseField("string! onDelete=cascade", "db", 1)).toHaveProperty("error");
    expect(parseField("transient", "api-response", 1)).toMatchObject({ type: { kind: "transient" } });
    expect(parseField("string?", "db", 4)).toMatchObject({ nullable: true, required: false, line: 4 });
  });

  it("block-style index and sideEffect entries with inline braces are not quoted", () => {
    const d = parseDb("```collection\nname: c\nfields:\n  _id: objectId!\nindexes:\n  - unique: true\n    keys: { a: 1 }\n```\n", "d.md");
    expect(d.errors).toEqual([]);
    expect(d.collections[0]!.indexes).toEqual([{ keys: { a: 1 }, unique: true }]);
    const f = parseFlow(apiBlock("sideEffects:\n  - collection: u\n    op: update\n    fields: [n]\nresponse:\n  _id: objectId"), "f.md");
    expect(f.errors).toEqual([]);
  });

  it("unterminated fence is a SPEC_PARSE_ERROR", () => {
    const f = parseFlow("# x\n\n```api\nid: a\n", "flow.md");
    expect(f.errors).toHaveLength(1);
    expect(f.errors[0]).toMatchObject({ code: "SPEC_PARSE_ERROR", severity: "BLOCKER", owner: "both", evidence: [{ file: "flow.md", line: 3 }] });
    expect(f.errors[0]!.message).toContain("unterminated ```api block");
    expect(parseDb("```collection\nname: c\n", "d.md").errors).toHaveLength(1);
  });

  describe("a spec the parser does not understand is never free of findings", () => {
    const API = "```api\nid: a\nmethod: POST\npath: /a\ncollection: c\nop: create\n```\n";
    const COLL = "```collection\nname: c\nfields: { _id: objectId! }\n```\n";
    const oneError = (errors: { code: string }[]) => {
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ code: "SPEC_PARSE_ERROR", severity: "BLOCKER", owner: "both" });
      return errors[0] as ReturnType<typeof parseFlow>["errors"][number];
    };

    it.each(["ts", "", "yaml", "API"])("an unterminated ```%s fence at the end of flow.md is a SPEC_PARSE_ERROR at its line", (lang) => {
      const e = oneError(parseFlow(`# x\n\n${API}\n\`\`\`${lang}\nconst a = 1;\n`, "flow.md").errors);
      expect(e.evidence[0]).toEqual({ file: "flow.md", line: 11 });
      expect(e.message).toContain("unterminated");
    });

    it("an unterminated ~~~ fence in db-relationship.md is a SPEC_PARSE_ERROR", () => {
      const e = oneError(parseDb(`${COLL}\n~~~sql\nselect 1;\n`, "db-relationship.md").errors);
      expect(e.evidence[0]).toEqual({ file: "db-relationship.md", line: 6 });
    });

    it("a fence left open before an api block (it swallows the block) is a SPEC_PARSE_ERROR at the open fence", () => {
      const f = parseFlow(`# x\n\n\`\`\`ts\nconst a = 1;\n\n${API}\n${API.replace("id: a", "id: b")}`, "flow.md");
      const e = oneError(f.errors);
      expect(e.evidence).toEqual([{ file: "flow.md", line: 3 }, { file: "flow.md", line: 6 }]);
      expect(e.message).toContain("```ts");
      expect(e.message).toContain("```api");
      expect(f.apis.map((a) => a.id)).toEqual(["b"]);
    });

    it("a longer outer fence may show a spec block as an example", () => {
      expect(parseFlow(`${API}\n\`\`\`\`md\n${API}\`\`\`\`\n`, "flow.md").errors).toEqual([]);
    });

    it.each([
      ["API", "api", "flow.md"],
      ["Step", "step", "flow.md"],
      ["Collection", "collection", "db-relationship.md"],
    ])("a ```%s fence is a SPEC_PARSE_ERROR naming the exact lowercase tag", (tag, lower, file) => {
      const md = `${file === "flow.md" ? API : COLL}\n\`\`\`${tag}\nid: s\nname: c\n\`\`\`\n`;
      const errors = file === "flow.md" ? parseFlow(md, file).errors : parseDb(md, file).errors;
      const e = oneError(errors);
      expect(e.evidence).toEqual([{ file, line: 9 + (file === "flow.md" ? 0 : -3) }]);
      expect(e.message).toContain(`\`\`\`${tag}`);
      expect(e.message).toContain(`use \`\`\`${lower}`);
    });

    it("flow.md with no api block is a SPEC_PARSE_ERROR", () => {
      const e = oneError(parseFlow("# Flow\n\nprose only\n\n```yaml\nid: a\nmethod: POST\n```\n\n```step\nid: s\ntouchesData: false\n```\n", "flow.md").errors);
      expect(e.message).toContain("no ```api blocks");
      expect(e.evidence).toEqual([{ file: "flow.md", line: 1 }]);
    });

    it("db-relationship.md with no collection block is a SPEC_PARSE_ERROR", () => {
      const e = oneError(parseDb("# DB\n\nprose only\n", "db-relationship.md").errors);
      expect(e.message).toContain("no ```collection blocks");
    });
  });
});
