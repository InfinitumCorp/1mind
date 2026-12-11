import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// An <option> without a value submits its visible text, and the interface
// translator rewrites that text: a translated console would send "открыто"
// where the server expects "open".
test("every console <option> carries its own value", () => {
  const src = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const options = src.match(/<option\b.*?<\/option>/g) ?? [];
  assert.ok(options.length > 0);
  assert.deepEqual(options.filter((o) => !o.startsWith('<option value="')), []);
});
