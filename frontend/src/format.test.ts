// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { formatMoney, makeBundle, translator } from "./format.ts";

test("exact bigint formatting including the negative sub-ruble case", () => {
  const format = (minor_units: string) =>
    formatMoney({ minor_units, currency: "RUB" }, "ru").replace(/\s/g, " ");
  assert.equal(format("9223372036854775807"), "92 233 720 368 547 758,07 ₽");
  assert.equal(format("-9223372036854775808"), "-92 233 720 368 547 758,08 ₽");
  assert.equal(format("-1"), "-0,01 ₽");
  assert.equal(format("0"), "0,00 ₽");
});

const ru = makeBundle(
  "ru",
  ["frontend", "errors"].map((file) =>
    readFileSync(
      new URL(`../../locales/ru/${file}.ftl`, import.meta.url),
      "utf8",
    ),
  ),
);

test("Russian fallback, parameter and plural forms", () => {
  const t = translator(ru, makeBundle("en", ["nav-settings = Settings"]));
  assert.equal(t("nav-settings"), "Settings");
  assert.match(t("login-submit"), /Войти/);
  assert.match(
    t("users-reset-title", { login: "fixture-user" }),
    /fixture-user/,
  );
  for (const [count, phrase] of [
    [0, "сеансов"],
    [1, "сеанс"],
    [2, "сеанса"],
    [5, "сеансов"],
    [11, "сеансов"],
    [21, "сеанс"],
    [22, "сеанса"],
    [25, "сеансов"],
  ] as const) {
    assert.ok(t("profile-active-sessions", { count }).endsWith(phrase));
  }
});

test("broken or excluded translation uses canonical Russian", () => {
  const incomplete = makeBundle(
    "en",
    ["nav-settings = { $missing }\nlogin-submit = Sign in"],
    ["nav-settings"],
  );
  const t = translator(ru, incomplete);
  assert.equal(t("nav-settings"), "Настройки");
  assert.equal(t("login-submit"), "Войти");
});
