import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { JsonObject } from "../src/json.ts";
import { schemaProblem } from "../src/schema.ts";
import type { Json } from "../src/types.ts";

describe("schemaProblem", () => {
  const schema: JsonObject = {
    type: "object",
    properties: { kind: { type: "string", enum: ["a", "b"] }, n: { type: "integer" }, list: { type: "array", items: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } }, any: true },
    required: ["kind"],
    additionalProperties: false,
  };
  it("passes what follows it", () => {
    assert.equal(schemaProblem({ kind: "a", n: 1, list: [{ id: "x" }], any: null }, schema), null);
    assert.equal(schemaProblem([1], { type: "array" }), null);
    assert.equal(schemaProblem({ more: 1 }, {}), null);
  });
  it("says where the rest does not", () => {
    const cases: [Json, RegExp][] = [
      [[], /^answer must be object, not array/],
      [null, /not null/],
      [{}, /answer\.kind is missing/],
      [{ kind: "c" }, /answer\.kind must be one of/],
      [{ kind: "a", n: 1.5 }, /answer\.n must be integer/],
      [{ kind: "a", x: 1 }, /answer\.x is not in the schema/],
      [{ kind: "a", list: [{ id: "x" }, { id: 2 }] }, /answer\.list\[1\]\.id must be string/],
    ];
    for (const [value, problem] of cases) assert.match(schemaProblem(value, schema)!, problem);
  });
});
