import assert from "node:assert/strict";
import { test } from "node:test";
import { findSessionIndex, sessionKey } from "./vm/sessionDetail.ts";

test("selects the exact session even when abbreviated IDs and titles match", () => {
  const sessions = [
    { id: "12345678", key: "12345678-first", title: "Build demo", pr: 0 },
    { id: "12345678", key: "12345678-second", title: "Build demo", pr: 0 },
  ];
  assert.equal(findSessionIndex(sessions, sessionKey(sessions[1])), 1);
  assert.equal(findSessionIndex(sessions, "12345678"), -1);
  assert.equal(findSessionIndex([{ ...sessions[1], pr: -1 }], "12345678-second"), -1);
});

test("can open a unique abbreviated ID from an older dashboard payload", () => {
  const legacy = [{ id: "12345678" }, { id: "87654321" }];
  assert.equal(findSessionIndex(legacy, "87654321"), 1);
  assert.equal(findSessionIndex([legacy[0], legacy[0]], "12345678"), -1);
});
