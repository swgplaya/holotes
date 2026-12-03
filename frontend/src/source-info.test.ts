// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import assert from "node:assert/strict";
import test from "node:test";
import { parseBuildInfo } from "./source-info.ts";

const digest = "a".repeat(64);
const valid = {
  version: "1.0.0-rc.1",
  buildId: digest,
  sourceSetId: "b".repeat(64),
  sourceSha256: "c".repeat(64),
  license: "AGPL-3.0-only",
  sourceUrl: "/source.tar.gz",
};

test("accepts a same-origin source offer and its exact digest", () => {
  assert.deepEqual(parseBuildInfo(valid), valid);
});

test("accepts an HTTPS source offer selected by the image owner", () => {
  assert.equal(
    parseBuildInfo({
      ...valid,
      sourceUrl: "https://sources.example.org/holotes.tar.gz",
    }).sourceUrl,
    "https://sources.example.org/holotes.tar.gz",
  );
});

test("rejects malformed or mismatched build metadata", () => {
  for (const invalid of [
    null,
    { ...valid, buildId: "development" },
    { ...valid, sourceSha256: "invalid" },
    { ...valid, sourceSetId: "invalid" },
    { ...valid, license: "MIT" },
    { ...valid, sourceUrl: "//external.example/source.tar.gz" },
    { ...valid, sourceUrl: "/bad\nurl" },
    { ...valid, sourceUrl: "/bad\\url" },
    { ...valid, sourceUrl: "javascript:alert(1)" },
    { ...valid, sourceUrl: "https://user:secret@example.org/source.tar.gz" },
  ]) {
    assert.throws(() => parseBuildInfo(invalid));
  }
});
