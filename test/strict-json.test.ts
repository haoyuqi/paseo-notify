import assert from "node:assert/strict";
import test from "node:test";
import { parseStrictJson, StrictJsonError } from "../server/strict-json.ts";

test("strict JSON checks decoded keys in each object independently", () => {
  const valid = String.raw`[{"x":"quote: \""},{"\u0078":-1.25e+2},null,true,false,{},[]]`;
  assert.deepEqual(parseStrictJson(valid), JSON.parse(valid));
  assert.throws(() => parseStrictJson('[{"x":1,"\\u0078":2}]'), { kind: "duplicate_key" });
  assert.throws(() => parseStrictJson('{"a":[{"\\u005f_proto__":1}]}'), { kind: "forbidden_key" });
});

test("strict JSON bounds nesting and normalizes malformed input errors", () => {
  const nested = (n: number) => "[".repeat(n) + "0" + "]".repeat(n);
  assert.deepEqual(parseStrictJson(nested(32)), JSON.parse(nested(32)));
  for (const raw of [
    nested(33), "", "-", "-.", "01", "1.", "1e", "1e-", "false true", "tru", "[1,]", "[1 2]",
    '{"x" 1}', '{"x":1 "y":2}', '{"\\q":2}', '"\\q"', '"line\nbreak"', '"unfinished', '"\\',
  ]) {
    assert.throws(() => parseStrictJson(raw), (error) =>
      error instanceof StrictJsonError && error.kind === "invalid_json" && error.message === "Invalid JSON");
  }
});
