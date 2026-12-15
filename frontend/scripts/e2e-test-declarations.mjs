// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import ts from "typescript";

// The runner starts a stand at module scope. Load only named declarations.
export async function declarations(path, names, bindings, result, locals = "") {
  const file = ts.createSourceFile(
    path,
    await readFile(new URL(path, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const code = names
    .map((name) => {
      const node = file.statements.find((item) =>
        ts.isVariableStatement(item)
          ? item.declarationList.declarations.some(
              (d) => d.name.getText() === name,
            )
          : item.name?.getText() === name,
      );
      assert.ok(node, name);
      return node.getText().replace(/^export /, "");
    })
    .join("\n");
  const body = path.endsWith(".ts") ? stripTypeScriptTypes(code) : code;
  if (typeof result === "function") result = result(file);
  return new Function(
    ...Object.keys(bindings),
    `"use strict"; ${locals}\n${body}\nreturn ${result};`,
  )(...Object.values(bindings));
}
