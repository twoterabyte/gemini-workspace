import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseToolHintArgs } from "./config.js";

describe("parseToolHintArgs", () => {
  it("leaves the decision to env and the config file when argv is empty", () => {
    assert.deepEqual(parseToolHintArgs([]), { hints: undefined, errors: [], help: false });
  });

  it("treats --yolo and --no-yolo as a pair", () => {
    assert.equal(parseToolHintArgs(["--yolo"]).hints, "yolo");
    assert.equal(parseToolHintArgs(["--no-yolo"]).hints, "standard");
  });

  it("accepts both hint names and reports an invalid value", () => {
    assert.equal(parseToolHintArgs(["--tool-hints=yolo"]).hints, "yolo");
    assert.equal(parseToolHintArgs(["--tool-hints=standard"]).hints, "standard");
    assert.equal(parseToolHintArgs(["--tool-hints=YOLO"]).hints, "yolo");
    const bad = parseToolHintArgs(["--tool-hints=bogus"]);
    assert.equal(bad.hints, undefined);
    assert.equal(bad.errors.length, 1);
    assert.match(bad.errors[0]!, /invalid --tool-hints value: bogus/);
  });

  it("reports a typo without dropping a valid switch in the same argv", () => {
    const parsed = parseToolHintArgs(["--yoloo", "--yolo"]);
    assert.equal(parsed.hints, "yolo");
    assert.deepEqual(parsed.errors, ["unknown argument: --yoloo"]);
  });

  it("recognizes help flags", () => {
    assert.equal(parseToolHintArgs(["--help"]).help, true);
    assert.equal(parseToolHintArgs(["-h"]).help, true);
    assert.equal(parseToolHintArgs(["--yolo"]).help, false);
  });
});
