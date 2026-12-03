// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { parse, Resource, serialize } from "@fluent/syntax";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";

const root = new URL("../../locales/", import.meta.url);

async function catalog(directory) {
  const messages = new Map();
  for (const file of (await readdir(directory))
    .filter((name) => name.endsWith(".ftl"))
    .sort()) {
    const ast = parse(await readFile(new URL(file, directory), "utf8"), {
      withSpans: false,
    });
    for (const entry of ast.body) {
      if (entry.type.endsWith("Comment")) continue;
      if (entry.type !== "Message" || !entry.value || entry.attributes.length) {
        throw new Error(`${file}: invalid or unsupported FTL entry`);
      }
      const key = entry.id.name;
      if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(key) || messages.has(key)) {
        throw new Error(`${file}: invalid or duplicate key ${key}`);
      }
      const args = {};
      function visit(node) {
        if (node === null || typeof node !== "object") return;
        if (node.type === "VariableReference") args[node.id.name] ??= "string";
        if (
          node.type === "SelectExpression" &&
          node.selector.type === "VariableReference"
        ) {
          args[node.selector.id.name] = "number";
          if (node.variants.filter((variant) => variant.default).length !== 1) {
            throw new Error(`${key}: expected one plural default`);
          }
        }
        if (
          ["TermReference", "MessageReference", "FunctionReference"].includes(
            node.type,
          )
        ) {
          throw new Error(
            `${key}: cross-message and function references are outside the identity catalog`,
          );
        }
        for (const value of Object.values(node)) visit(value);
      }
      visit(entry.value);
      const signature = Object.fromEntries(
        Object.entries(args).sort(([a], [b]) => a.localeCompare(b)),
      );
      messages.set(key, {
        signature,
        source: createHash("sha256")
          .update(serialize(new Resource([entry])))
          .digest("hex"),
      });
    }
  }
  return messages;
}

const canonical = await catalog(new URL("ru/", root));
if (!canonical.size) throw new Error("Missing Russian catalog");
if (process.argv.includes("--catalog")) {
  console.log(JSON.stringify(Object.fromEntries(canonical), null, 2));
}
const community = {};
for (const item of await readdir(new URL("community/", root), {
  withFileTypes: true,
})) {
  if (!item.isDirectory()) continue;
  const locale = item.name;
  try {
    if (Intl.getCanonicalLocales(locale)[0] !== locale || locale === "ru")
      throw new Error("invalid locale");
    const directory = new URL(`community/${locale}/`, root);
    const manifest = JSON.parse(
      await readFile(new URL("manifest.json", directory), "utf8"),
    );
    if (typeof manifest.author !== "string" || !manifest.author.trim())
      throw new Error("missing author");
    const translations = await catalog(directory);
    const keys = [];
    for (const [key, actual] of translations) {
      const expected = canonical.get(key);
      if (
        !expected ||
        manifest.sources?.[key] !== expected.source ||
        JSON.stringify(actual.signature) !== JSON.stringify(expected.signature)
      ) {
        console.warn(`${locale}: obsolete, stale or invalid key ${key}`);
      } else {
        keys.push(key);
      }
    }
    const missing = [...canonical.keys()].filter(
      (key) => !translations.has(key),
    );
    if (missing.length)
      console.warn(`${locale}: missing ${missing.join(", ")}`);
    if (keys.length) community[locale] = keys;
  } catch (error) {
    console.warn(`${locale}: translation package excluded: ${error.message}`);
  }
}
const entries = [...canonical].map(([key, { signature }]) => {
  const members = Object.entries(signature).map(
    ([name, type]) => `${JSON.stringify(name)}: ${type}`,
  );
  return `  ${JSON.stringify(key)}: ${members.length ? `{${members.join("; ")}}` : "undefined"};`;
});
await writeFile(
  new URL("../src/messages.generated.ts", import.meta.url),
  `// Generated from locales; do not edit.\nexport interface Messages {\n${entries.join("\n")}\n}\nexport const communityKeys: Record<string, string[]> = ${JSON.stringify(community)};\n`,
);
