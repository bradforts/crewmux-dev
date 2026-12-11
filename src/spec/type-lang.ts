import type { Field, FieldType, Scalar } from "./types.js";

type Where = "api-request" | "api-response" | "db";

const SCALARS: readonly string[] = ["string", "number", "int", "bool", "date", "objectId", "decimal", "any"];
const ON_DELETE: readonly string[] = ["cascade", "restrict", "nullify", "keep"];
const NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export const isFieldName = (s: string): boolean => NAME.test(s);

class TypeError_ extends Error {}

/** Recursive-descent reader over one field's type text. */
class Reader {
  pos = 0;
  constructor(
    readonly text: string,
    readonly where: Where,
    readonly line: number,
  ) {}

  fail(msg: string): never {
    throw new TypeError_(`${msg} (at column ${this.pos + 1} of "${this.text}")`);
  }
  ws(): void {
    while (this.text[this.pos] === " " || this.text[this.pos] === "\t") this.pos++;
  }
  eat(s: string): boolean {
    if (!this.text.startsWith(s, this.pos)) return false;
    this.pos += s.length;
    return true;
  }
  word(): string {
    const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(this.text.slice(this.pos));
    if (!m) this.fail("expected a name");
    this.pos += m[0].length;
    return m[0];
  }
  /** Text inside balanced parentheses; the opening "(" is already consumed. */
  parenBody(): string {
    let depth = 1;
    const start = this.pos;
    while (this.pos < this.text.length) {
      const c = this.text[this.pos++];
      if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return this.text.slice(start, this.pos - 1).trim();
    }
    return this.fail("unclosed (");
  }

  field(): Field {
    let type = this.base();
    while (this.eat("[]")) type = { kind: "array", of: type };
    const required = this.eat("!");
    const nullable = !required && this.eat("?");
    return { type, required, nullable, line: this.line };
  }

  base(): FieldType {
    this.ws();
    if (this.eat("{")) return this.object();
    const w = this.word();
    if (SCALARS.includes(w)) return { kind: "scalar", name: w as Scalar };
    if (w === "ref") {
      if (!this.eat("(")) this.fail("expected ( after ref");
      const collection = this.parenBody();
      if (!isFieldName(collection)) this.fail(`bad collection name "${collection}"`);
      return { kind: "ref", collection };
    }
    if (w === "computed" || w === "joined" || w === "transient") {
      if (this.where !== "api-response") this.fail(`${w} is only allowed in an api response`);
      if (w === "transient") return { kind: "transient" };
      if (!this.eat("(")) this.fail(`expected ( after ${w}`);
      const body = this.parenBody();
      if (w === "computed") {
        if (!body) this.fail("computed() needs an expression");
        return { kind: "computed", expr: body };
      }
      const m = /^([A-Za-z_$][A-Za-z0-9_$]*)\.([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(body);
      if (!m) this.fail("joined() needs <collection>.<field>");
      return { kind: "joined", collection: m[1]!, field: m[2]! };
    }
    return this.fail(`unknown type "${w}"`);
  }

  object(): FieldType {
    const fields: Record<string, Field> = {};
    for (;;) {
      this.ws();
      if (this.eat("}")) return { kind: "object", fields };
      const name = this.word();
      if (name in fields) this.fail(`duplicate field "${name}"`);
      this.ws();
      if (!this.eat(":")) this.fail("expected :");
      fields[name] = this.field();
      this.ws();
      if (!this.eat(",") && this.text[this.pos] !== "}") this.fail("expected , or }");
    }
  }
}

const applyDbModifiers = (r: Reader, field: Field): void => {
  const modifier = /\s*(onDelete|default)=(\S+)/y;
  for (;;) {
    modifier.lastIndex = r.pos;
    const m = modifier.exec(r.text);
    if (!m) break;
    r.pos = modifier.lastIndex;
    if (m[1] === "default") {
      field.default = m[2]!;
      continue;
    }
    if (field.type.kind !== "ref") r.fail("onDelete is only allowed on ref fields");
    if (!ON_DELETE.includes(m[2]!)) r.fail(`bad onDelete value "${m[2]}"`);
    field.onDelete = m[2] as NonNullable<Field["onDelete"]>;
  }
};

/** Parse one field's type text, e.g. `ref(users)! onDelete=restrict`. */
export function parseField(text: string, where: Where, line: number): Field | { error: string } {
  const r = new Reader(text.trim(), where, line);
  try {
    const field = r.field();
    if (where === "db") applyDbModifiers(r, field);
    r.ws();
    if (r.pos < r.text.length) r.fail(`unexpected "${r.text.slice(r.pos)}"`);
    return field;
  } catch (e) {
    if (e instanceof TypeError_) return { error: e.message };
    throw e;
  }
}
