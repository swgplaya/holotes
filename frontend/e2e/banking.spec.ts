// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { join } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const password = process.env.HOLOTES_E2E_PASSWORD;
if (!password) throw new Error("Missing ephemeral fixture password");
const statement = fileURLToPath(
  new URL("../../demo_data/tbank_demo_statement.csv", import.meta.url),
);

test.afterEach(async ({ page, baseURL }, result) => {
  if (result.status === result.expectedStatus || !baseURL) return;
  const csrf = await page.request
    .get("/api/v1/auth/csrf", { timeout: 5_000 })
    .catch(() => undefined);
  if (!csrf?.ok()) return;
  await page.request
    .post("/api/v1/auth/logout", {
      headers: {
        "x-csrf-token": (await csrf.json()).csrf_token,
        origin: baseURL,
      },
      timeout: 5_000,
    })
    .catch(() => undefined);
});

async function login(page: Page, user: string) {
  await page.goto("/");
  await page.getByLabel("Логин", { exact: true }).fill(user);
  await page.getByLabel("Пароль", { exact: true }).fill(password!);
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(page.getByRole("navigation")).toBeVisible();
}

async function logout(page: Page) {
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Вход", exact: true }),
  ).toBeVisible();
}

async function snapshot(page: Page, name: string) {
  const dir = process.env.HOLOTES_BANKING_VISUAL_DIR;
  if (!dir) return;
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({ path: join(dir, name + ".png") });
}

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate(
    (theme) => localStorage.setItem("holotes-theme", theme),
    theme,
  );
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

async function importing(
  page: Page,
  inserted: number,
  duplicates: number,
  confirmation?: {
    before: () => Promise<void>;
    after: () => Promise<void>;
  },
) {
  if (inserted > 0) {
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Выбрать файл" }).press("Enter");
    await (await chooser).setFiles(statement);
  } else {
    const transfer = await page.evaluateHandle(
      (bytes) => {
        const drop = new DataTransfer();
        drop.items.add(
          new File([Uint8Array.from(bytes)], "tbank_demo_statement.csv", {
            type: "text/csv",
          }),
        );
        return drop;
      },
      Array.from(readFileSync(statement)),
    );
    await page
      .locator(".bank-drop")
      .dispatchEvent("drop", { dataTransfer: transfer });
    await transfer.dispose();
  }
  await expect(
    page.getByText("Выбран файл: tbank_demo_statement.csv"),
  ).toBeVisible();
  const uploaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/imports/previews" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Предпросмотр выписки" }).click();
  const response = await uploaded;
  if (!response.ok()) {
    const body = await response.json().catch(() => undefined);
    const code = /^[a-z_]{1,60}$/.test(body?.code) ? body.code : "unknown";
    const requestId = response.headers()["x-request-id"];
    throw new Error(
      `Bank preview returned HTTP ${response.status()} (${code}, request ${requestId ?? "unavailable"})`,
    );
  }
  const previewCount = page.getByText(/^Исходных строк:/);
  await expect(previewCount).toBeVisible();
  await expect(previewCount).toHaveText(
    "Исходных строк: 877. Подготовлено операций: 877. Показано: 20.",
  );
  if (inserted === 877) await snapshot(page, "banking-import-preview-light");
  await confirmation?.before();
  await page.getByRole("button", { name: "Подтвердить импорт" }).click();
  await confirmation?.after();
  await expect(
    page.getByRole("status").filter({
      hasText:
        "Обработано: 877. Новых: " +
        inserted +
        ". Повторных: " +
        duplicates +
        ".",
    }),
  ).toBeVisible();
  if (inserted === 877) await snapshot(page, "banking-import-result-light");
}

function disposableCommand(args: string[]) {
  const project = process.env.HOLOTES_E2E_PROJECT;
  if (!project || !/^holotes-e2e-[a-f0-9]{12}$/.test(project)) {
    throw new Error("Restart requires the disposable Compose project");
  }
  return {
    executable: process.env.HOLOTES_DOCKER ?? "docker",
    arguments: [
      "compose",
      "--env-file",
      ".env.example",
      "-p",
      project,
      "-f",
      "compose.yaml",
      ...args,
    ],
    options: {
      cwd: fileURLToPath(new URL("../../backend/", import.meta.url)),
      encoding: "utf8" as const,
      timeout: 45_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  };
}
function disposableDocker(...args: string[]) {
  const command = disposableCommand(args);
  return execFileSync(command.executable, command.arguments, command.options);
}
function logFor(id: string | undefined) {
  if (!id) throw new Error("Missing backend request ID");
  return disposableDocker("logs", "--no-color", "--no-log-prefix", "server")
    .split("\n")
    .flatMap((line) => {
      try {
        const event = JSON.parse(line);
        return event.span?.request_id === id ||
          event.spans?.some(
            (span: { request_id?: string }) => span.request_id === id,
          )
          ? [event.fields]
          : [];
      } catch {
        return [];
      }
    });
}

test("statement, financial totals, RBAC and batch removal", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await login(page, "e2e-admin");
  await setTheme(page, "light");
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Импорт" })
    .click();
  await expect(page.getByText("Выписки ещё не импортированы.")).toBeVisible();
  await snapshot(page, "banking-import-empty-light");
  let firstReceipt: unknown;
  let firstUrl = "";
  let key = "";
  let attempts = 0;
  const interceptConfirmation = async () => {
    await page.route(
      "**/api/v1/imports/previews/*/confirm",
      async (route) => {
        firstUrl = route.request().url();
        const currentKey = route.request().headers()["idempotency-key"] ?? "";
        if (++attempts === 1) {
          key = currentKey;
          await route.fulfill({ status: 503, json: { code: "bank_busy" } });
          return;
        }
        expect(currentKey).toBe(key);
        const accepted = await route.fetch();
        expect(accepted.status()).toBe(200);
        firstReceipt = await accepted.json();
        await route.abort("connectionreset");
      },
      { times: 2 },
    );
  };
  await importing(page, 877, 0, {
    before: interceptConfirmation,
    after: async () => {
      await expect(page.getByRole("alert")).toContainText(
        "Банковские данные сейчас изменяет другой запрос.",
      );
      const lost = page.waitForEvent("requestfailed", {
        predicate: (request) => request.url() === firstUrl,
      });
      await page
        .getByRole("button", { name: "Повторить подтверждение" })
        .click();
      await lost;
      await expect(
        page.getByRole("button", { name: "Повторить подтверждение" }),
      ).toBeVisible();
      await page.reload();
      await expect(
        page.getByText(/Ответ на подтверждение импорта ещё не получен/),
      ).toBeVisible();
      const replay = page.waitForResponse(
        (response) => response.url() === firstUrl,
      );
      await page
        .getByRole("button", { name: "Повторить подтверждение" })
        .click();
      expect((await replay).request().headers()["idempotency-key"]).toBe(key);
      expect(await (await replay).json()).toEqual(firstReceipt);
    },
  });
  expect(key).not.toBe("");
  const retry = async () => {
    const token = (await (await page.request.get("/api/v1/auth/csrf")).json())
      .csrf_token;
    const response = await page.request.post(firstUrl, {
      headers: {
        "x-csrf-token": token,
        "idempotency-key": key,
        origin: new URL(page.url()).origin,
      },
    });
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual(firstReceipt);
  };
  disposableDocker("restart", "server");
  await expect
    .poll(
      async () =>
        page.request.get("/health/ready").then(
          (response) => response.status(),
          () => 0,
        ),
      {
        timeout: 25_000,
      },
    )
    .toBe(200);
  await retry();
  await page.getByRole("button", { name: "Загрузить другую выписку" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await importing(page, 0, 877);
  await expect(
    page.getByRole("button", { name: "Просмотреть партию" }),
  ).toHaveCount(2);
  await snapshot(page, "banking-import-result-mobile");
  await page
    .getByRole("heading", { name: "Журнал импортов" })
    .scrollIntoViewIfNeeded();
  await snapshot(page, "banking-import-history-mobile");
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page
    .getByRole("heading", { name: "Журнал импортов" })
    .scrollIntoViewIfNeeded();
  await snapshot(page, "banking-import-history-light");
  await page
    .getByRole("button", { name: "Просмотреть партию" })
    .first()
    .click();
  await expect(
    page.getByRole("heading", { name: /Партия «tbank_demo/ }),
  ).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "Скачать выписку" }).first().click();
  expect((await download).suggestedFilename()).toBe("tbank_demo_statement.csv");
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeGreaterThan(0);
  for (const selector of [".sidebar", ".toolbar"]) {
    const position = await page.locator(selector).boundingBox();
    expect(Math.abs(position?.y ?? Infinity)).toBeLessThan(1);
  }
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Операции" })
    .click();
  await expect(page.getByText(/25\s*396\s*142,86\s*₽/)).toBeVisible();
  await expect(page.getByText(/23\s*222\s*813,53\s*₽/)).toBeVisible();
  await expect(page.getByText(/2\s*173\s*329,33\s*₽/)).toHaveCount(2);
  await expect(page.getByRole("row")).toHaveCount(51);
  await snapshot(page, "banking-operations-light");
  await page.getByRole("button", { name: "Вперёд" }).click();
  await expect(
    page.getByText("Страница 2 из 18. Записи 51–100 из 877."),
  ).toBeVisible();
  await page.getByLabel("Дата проведения с").fill("2024-08-01");
  await page.getByLabel("Дата проведения по").fill("2024-08-01");
  await expect(page.getByRole("row")).toHaveCount(2);
  await expect(page.getByText(/125\s*000,00\s*₽/)).not.toHaveCount(0);
  await snapshot(page, "banking-operations-period-light");
  await page.getByRole("button", { name: "Сбросить фильтры" }).click();
  for (const [width, height] of [
    [1920, 1080],
    [1366, 768],
    [1280, 720],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("button", { name: "Вперёд" })).toBeInViewport();
    await snapshot(page, `banking-operations-light-${width}`);
  }
  const extreme = "**/api/v1/transactions?*";
  await page.route(extreme, async (route) => {
    const response = await route.fetch();
    const value = await response.json();
    const max = { minor_units: "9223372036854775807", currency: "RUB" };
    const min = { minor_units: "-9223372036854775808", currency: "RUB" };
    await route.fulfill({
      response,
      json: { ...value, income: max, expense: max, net: min, balance: min },
    });
  });
  await page.reload();
  await expect(
    page.getByText(/[−-]92\s*233\s*720\s*368\s*547\s*758,08\s*₽/),
  ).toHaveCount(2);
  for (const [width, height, columns] of [
    [1920, 1080, 4],
    [1366, 768, 4],
    [1280, 720, 4],
    [1100, 780, 2],
    [390, 844, 1],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(
      await page
        .locator(".bank-kpis")
        .evaluate(
          (grid) =>
            getComputedStyle(grid).gridTemplateColumns.split(" ").length,
        ),
    ).toBe(columns);
    for (const kpi of await page.locator(".bank-kpi strong").all()) {
      expect(
        await kpi.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const rects = Array.from(range.getClientRects());
          return (
            rects.length === 1 &&
            (rects[0]?.width ?? Infinity) <= element.clientWidth + 1
          );
        }),
      ).toBe(true);
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  }
  await page.unroute(extreme);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await setTheme(page, "dark");
  await expect(page.getByRole("row")).toHaveCount(51);
  for (const [width, height] of [
    [1920, 1080],
    [1366, 768],
    [1280, 720],
  ] as const) {
    await page.setViewportSize({ width, height });
    const table = page.locator(".bank-entries-operations");
    const head = table.getByRole("columnheader").first();
    const before = (await head.boundingBox())!.y;
    await table.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    expect(
      await table.evaluate((element) => element.scrollTop),
    ).toBeGreaterThan(0);
    expect(Math.abs((await head.boundingBox())!.y - before)).toBeLessThan(2);
    await expect(page.getByRole("button", { name: "Вперёд" })).toBeInViewport();
    await expect(page.getByRole("navigation")).toBeInViewport();
    await table.evaluate((element) => {
      element.scrollTop = 0;
    });
    await snapshot(page, `banking-operations-dark-${width}`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const cards = page.getByRole("list", { name: "Строки банковских операций" });
  await expect(cards.getByRole("listitem")).toHaveCount(50);
  await cards.getByText("Подробности", { exact: true }).first().click();
  await expect(
    cards.getByText("Назначение платежа", { exact: true }).first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Основная навигация" }).click();
  await expect(page.getByRole("navigation")).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Основная навигация" }),
  ).toBeFocused();
  await page.evaluate(() => window.scrollTo(0, 0));
  await snapshot(page, "banking-operations-mobile");
  await cards.getByRole("listitem").first().scrollIntoViewIfNeeded();
  await snapshot(page, "banking-operations-mobile-cards");
  await page.setViewportSize({ width: 1366, height: 768 });

  const token = (await (await page.request.get("/api/v1/auth/csrf")).json())
    .csrf_token;
  for (const role of ["editor", "viewer"]) {
    const user = "bank-e2e-" + role;
    const created = await page.request.post("/api/v1/users", {
      headers: { "x-csrf-token": token, origin: new URL(page.url()).origin },
      data: { login: user, password, role },
    });
    expect(created.status()).toBe(201);
    const isolated = await browser.newContext({ ignoreHTTPSErrors: true });
    const member = await isolated.newPage();
    try {
      await login(member, user);
      if (role === "editor") {
        await member
          .getByRole("navigation")
          .getByRole("link", { name: "Импорт" })
          .click();
        await expect(
          member.getByRole("button", { name: "Просмотреть партию" }),
        ).toHaveCount(2);
        await expect(
          member.getByRole("button", { name: "Удалить партию" }),
        ).toHaveCount(0);
        await expect(
          member.getByRole("heading", { name: "Административное удаление" }),
        ).toHaveCount(0);
        await snapshot(member, "banking-editor");
      } else {
        await expect(
          member.getByRole("navigation").getByRole("link", { name: "Импорт" }),
        ).toHaveCount(0);
        expect((await member.request.get("/api/v1/imports")).status()).toBe(
          403,
        );
        expect(
          (await member.request.get("/api/v1/transactions")).status(),
        ).toBe(403);
        await snapshot(member, "banking-viewer");
      }
    } finally {
      await isolated.close();
    }
  }
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Импорт" })
    .click();
  for (const remaining of [1, 0]) {
    await page.getByRole("button", { name: "Удалить партию" }).first().click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Подтвердить удаление" })
      .click();
    await expect(
      page.getByRole("button", { name: "Удалить партию" }),
    ).toHaveCount(remaining);
    const data = await (await page.request.get("/api/v1/transactions")).json();
    expect(data.total).toBe(remaining ? 877 : 0);
  }
  for (const [action, explanation] of [
    ["Удалить несвязанные операции", /нет связей с партиями/],
    ["Очистить банковские данные", /Удалятся все банковские операции и партии/],
  ] as const) {
    await page.getByRole("button", { name: action }).click();
    await expect(page.getByRole("dialog")).toContainText(explanation);
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Подтвердить удаление" })
      .click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
  }
  await retry();
  expect(
    (await (await page.request.get("/api/v1/transactions")).json()).total,
  ).toBe(0);
  const logs = disposableDocker("logs", "--no-color", "server", "web");
  for (const text of [
    "DEMO-START",
    "40802810999900000001",
    "9901000001",
    "tbank_demo_statement.csv",
  ])
    expect(logs).not.toContain(text);
  await logout(page);
});

test("release import measurements", async ({ page, browser }) => {
  const benchmark = process.env.HOLOTES_BANK_BENCH;
  test.skip(
    benchmark !== "1" && benchmark !== "heavy",
    "Opt-in performance run",
  );
  test.setTimeout(480_000);
  clearFixtureBankRows();
  await login(page, "e2e-admin");
  const origin = new URL(page.url()).origin;
  const token = (await (await page.request.get("/api/v1/auth/csrf")).json())
    .csrf_token;
  const auth = { "x-csrf-token": token, origin };
  const user = "bank-e2e-bench-reader";
  expect(
    (
      await page.request.post("/api/v1/users", {
        headers: auth,
        data: { login: user, password, role: "editor" },
      })
    ).status(),
  ).toBe(201);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const reader = await context.newPage();
    await login(reader, user);
    for (const [run, count, padding] of [
      [1, 10_000, 0],
      [2, 100_000, 0],
      [3, 100_000, 0],
      [4, 100_000, 290],
    ] as const) {
      if (benchmark === "heavy" && run !== 4) continue;
      const marker = `isolated-tbank-bench-${run}-${count}`;
      const header =
        "Номер счёта;Дебет/Кредит;Дата проведения;Сумма в валюте счёта;Валюта счёта;Описание операции\n";
      const data = Buffer.from(
        header +
          Array.from(
            { length: count },
            (_, i) =>
              "1;Кредит;01.08.2024;1;643;" +
              marker +
              "-" +
              i +
              "X".repeat(padding) +
              "\n",
          ).join(""),
      );
      const start = performance.now();
      const preview = await page.request.post("/api/v1/imports/previews", {
        headers: {
          ...auth,
          "x-filename": "synthetic.csv",
          "content-type": "application/octet-stream",
        },
        data,
        timeout: 100_000,
      });
      expect(preview.status()).toBe(201);
      const candidate = await preview.json();
      const previewMs = performance.now() - start;
      expect(candidate.received).toBe(count);
      const timings: number[] = [];
      let confirming = true;
      const confirmationStarted = performance.now();
      let confirmMs = 0;
      const key = crypto.randomUUID();
      const commit = () =>
        page.request.post(
          "/api/v1/imports/previews/" + candidate.id + "/confirm",
          {
            headers: { ...auth, "idempotency-key": key },
            timeout: 100_000,
          },
        );
      let [confirmed] = await Promise.all([
        commit().finally(() => {
          confirmMs = performance.now() - confirmationStarted;
          confirming = false;
        }),
        (async () => {
          while (confirming) {
            const begin = performance.now();
            expect(
              (
                await reader.request.get("/api/v1/profile", { timeout: 10_000 })
              ).status(),
            ).toBe(200);
            timings.push(performance.now() - begin);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        })(),
      ]);
      if (!confirmed.ok()) {
        const requestId = confirmed.headers()["x-request-id"];
        const diagnostic = logFor(requestId);
        console.log(
          JSON.stringify({
            diagnosticCount: count,
            requestId,
            httpStatus: confirmed.status(),
            diagnostic,
          }),
        );
        expect([503, 504]).toContain(confirmed.status());
        const interim = await page.request.get("/api/v1/transactions");
        expect(interim.status()).toBe(200);
        const interimTotal = (await interim.json()).total;
        if (diagnostic.some((event) => event.sqlstate === "57014")) {
          expect(interimTotal).toBe(0);
          const history = await page.request.get("/api/v1/imports");
          expect(history.status()).toBe(200);
          expect((await history.json()).total).toBe(0);
        } else {
          expect([0, count]).toContain(interimTotal);
        }
        const retryStarted = performance.now();
        confirmed = await commit();
        confirmMs += performance.now() - retryStarted;
      }
      expect(confirmed.status()).toBe(200);
      expect((await confirmed.json()).inserted).toBe(count);
      const pageStarted = performance.now();
      const entries = await reader.request.get("/api/v1/transactions?size=50");
      expect(entries.status()).toBe(200);
      expect((await entries.json()).total).toBe(count);
      const pageMs = performance.now() - pageStarted;
      const memory = disposableDocker(
        "exec",
        "-T",
        "server",
        "grep",
        "^VmHWM:",
        "/proc/1/status",
      ).trim();
      const sql = (query: string) =>
        JSON.parse(
          disposableDocker(
            "exec",
            "-T",
            "db",
            "psql",
            "-XAt",
            "-U",
            "holotes_bootstrap",
            "-d",
            "holotes_dev",
            "-c",
            "EXPLAIN (ANALYZE,FORMAT JSON) " + query,
          ),
        )[0]["Execution Time"];
      const aggregateMs = sql(
        "SELECT count(*),sum(signed_amount_minor) FROM holotes.bank_transactions",
      );
      const indexPageMs = sql(
        "SELECT id,posted_at FROM holotes.bank_transactions ORDER BY posted_at DESC,id DESC LIMIT 50",
      );
      const logs = disposableDocker(
        "logs",
        "--no-color",
        "--no-log-prefix",
        "server",
      );
      expect(logs).not.toContain(marker);
      const previewLog = logFor(preview.headers()["x-request-id"]);
      const confirmationLog = logFor(confirmed.headers()["x-request-id"]);
      const parseTimings = [...previewLog, ...confirmationLog]
        .filter(
          (fields) =>
            fields?.rows === count && typeof fields.parse_ms === "number",
        )
        .map((fields) => fields.parse_ms);
      expect(parseTimings.length).toBeGreaterThanOrEqual(1);
      console.log(
        JSON.stringify({
          run,
          count,
          bytes: data.length,
          previewMs,
          parseTimings,
          wait: confirmationLog.find(
            (event) => event.message === "bank write acquired",
          ),
          confirmMs,
          aggregateMs,
          indexPageMs,
          pageMs,
          backendPeak: memory,
          readCount: timings.length,
          readMaxMs: Math.max(...timings),
        }),
      );
      const cleanupStarted = performance.now();
      const deleted = await page.request.delete("/api/v1/transactions/all", {
        headers: { ...auth, "idempotency-key": crypto.randomUUID() },
      });
      const cleanupMs = performance.now() - cleanupStarted;
      if (!deleted.ok()) {
        expect([503, 504]).toContain(deleted.status());
        const requestId = deleted.headers()["x-request-id"];
        console.log(
          JSON.stringify({
            kind: "bench_cleanup_timeout",
            run,
            status: deleted.status(),
            cleanupMs,
            requestId,
            diagnostic: logFor(requestId),
          }),
        );
        const unchanged = await page.request.get("/api/v1/transactions");
        expect(unchanged.status()).toBe(200);
        expect((await unchanged.json()).total).toBe(count);
        // Reset only the disposable fixture after confirming atomic rollback.
        clearFixtureBankRows();
      } else {
        expect(await deleted.json()).toEqual({
          batches: 1,
          transactions: count,
        });
        console.log(
          JSON.stringify({ kind: "bench_cleanup_complete", run, cleanupMs }),
        );
      }
      if (run === 2) {
        const headers = {
          ...auth,
          "x-filename": "limit.csv",
          "content-type": "application/octet-stream",
        };
        const tooMany = await page.request.post("/api/v1/imports/previews", {
          headers,
          data: Buffer.concat([
            data,
            Buffer.from("1;Кредит;01.08.2024;1;643;overflow\n"),
          ]),
          timeout: 100_000,
        });
        expect(tooMany.status()).toBe(201);
        expect((await tooMany.json()).errors[0].code).toBe("row_limit");
        const tooLarge = await page.request.post("/api/v1/imports/previews", {
          headers,
          data: Buffer.alloc(48 * 1024 * 1024 + 1),
          timeout: 100_000,
        });
        expect(tooLarge.status()).toBe(413);
        expect((await tooLarge.json()).code).toBe("file_too_large");
      }
    }

    await parallelConfirmations(page, reader, auth);
  } finally {
    await context.close();
    await logout(page);
  }
});

function fixtureSql(query: string) {
  return [
    "exec",
    "-T",
    "db",
    "psql",
    "-XAt",
    "-U",
    "holotes_bootstrap",
    "-d",
    "holotes_dev",
    "-c",
    query,
  ];
}
function clearFixtureBankRows() {
  disposableDocker(
    ...fixtureSql(
      "TRUNCATE holotes.import_batch_operations, holotes.import_batches, holotes.bank_transactions",
    ),
  );
}

async function parallelConfirmations(
  admin: Page,
  editor: Page,
  auth: { "x-csrf-token": string; origin: string },
) {
  const observer = "bank-e2e-bench-observer";
  expect(
    (
      await admin.request.post("/api/v1/users", {
        headers: auth,
        data: { login: observer, password, role: "editor" },
      })
    ).status(),
  ).toBe(201);
  const editorAuth = {
    ...auth,
    "x-csrf-token": (
      await (await editor.request.get("/api/v1/auth/csrf")).json()
    ).csrf_token as string,
  };
  const preview = async (
    browser: Page,
    headers: typeof auth,
    offset: number,
  ) => {
    const data = Buffer.from(
      "Номер счёта;Дебет/Кредит;Дата проведения;Сумма в валюте счёта;Валюта счёта;Описание операции\n" +
        Array.from(
          { length: 100_000 },
          (_, i) => `1;Кредит;01.08.2024;1;643;parallel-${offset + i}\n`,
        ).join(""),
    );
    const response = await browser.request.post("/api/v1/imports/previews", {
      data,
      headers: {
        ...headers,
        "x-filename": "parallel.csv",
        "content-type": "application/octet-stream",
      },
      timeout: 100_000,
    });
    expect(response.status()).toBe(201);
    return (await response.json()) as { id: string; sha256: string };
  };
  const [first, second] = await Promise.all([
    preview(admin, auth, 0),
    preview(editor, editorAuth, 50_000),
  ]);
  expect(first.sha256).not.toBe(second.sha256);
  const [one, two] = [first.id, second.id];
  const confirm = (
    browser: Page,
    headers: typeof auth,
    id: string,
    key: string,
  ) =>
    browser.request.post(`/api/v1/imports/previews/${id}/confirm`, {
      headers: { ...headers, "idempotency-key": key },
      timeout: 100_000,
    });
  const aggregate = async () => {
    const response = await admin.request.get("/api/v1/transactions");
    expect(response.status()).toBe(200);
    return (await response.json()).total as number;
  };
  const batchCount = () =>
    Number(
      disposableDocker(
        ...fixtureSql("SELECT count(*) FROM holotes.import_batches"),
      ).trim(),
    );
  const command = disposableCommand(
    fixtureSql("SELECT pg_advisory_lock(725619047114); SELECT pg_sleep(12)"),
  );
  const held = promisify(execFile)(
    command.executable,
    command.arguments,
    command.options,
  );
  const firstKey = crypto.randomUUID();
  const secondKey = crypto.randomUUID();
  const receipts = () =>
    disposableDocker(
      ...fixtureSql(
        "SELECT count(*) FROM holotes.command_receipts WHERE operation='confirm_import'",
      ),
    ).trim();
  const receiptsBefore = receipts();
  try {
    await expect
      .poll(() =>
        disposableDocker(
          ...fixtureSql("SELECT pg_try_advisory_lock(725619047114)"),
        ).trim(),
      )
      .toBe("f");
    const refused = await Promise.all([
      confirm(admin, auth, one, firstKey),
      confirm(editor, editorAuth, two, secondKey),
      confirm(admin, auth, one, crypto.randomUUID()),
    ]);
    expect(refused.map((response) => response.status()).sort()).toEqual([
      429, 503, 503,
    ]);
    for (const response of refused) {
      const requestId = response.headers()["x-request-id"];
      expect(await response.json()).toEqual({
        code: response.status() === 503 ? "bank_busy" : "bank_capacity",
      });
      const diagnostic = logFor(requestId);
      expect(diagnostic).toContainEqual(
        expect.objectContaining(
          response.status() === 503
            ? { stage: "bank_lock", sqlstate: "57014" }
            : { message: "bank import slots occupied" },
        ),
      );
      console.log(
        JSON.stringify({
          kind: "forced_lock_timeout",
          status: response.status(),
          requestId,
          diagnostic,
        }),
      );
    }
    expect(await aggregate()).toBe(0);
    expect(batchCount()).toBe(0);
    expect(receipts()).toBe(receiptsBefore);
  } finally {
    await held;
  }
  const reader = await editor
    .context()
    .browser()!
    .newContext({ ignoreHTTPSErrors: true });
  try {
    const readPage = await reader.newPage();
    await login(readPage, observer);
    let active = true;
    const all = Promise.all([
      confirm(admin, auth, one, firstKey),
      confirm(editor, editorAuth, two, secondKey),
    ]).finally(() => {
      active = false;
    });
    const reads: number[] = [];
    while (active) {
      const readOperations = reads.length % 2 === 0;
      const response = await readPage.request.get(
        readOperations ? "/api/v1/transactions?size=25" : "/api/v1/profile",
      );
      reads.push(response.status());
      if (readOperations && response.ok()) {
        expect([0, 100_000, 150_000]).toContain((await response.json()).total);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((status) => status === 200)).toBe(true);
    const responses = await all;
    expect(responses.some((response) => response.ok())).toBe(true);
    for (const response of responses) {
      expect([200, 503]).toContain(response.status());
      const requestId = response.headers()["x-request-id"];
      console.log(
        JSON.stringify({
          kind: "parallel_confirmation",
          status: response.status(),
          requestId,
          reads: reads.length,
          diagnostic: logFor(requestId),
        }),
      );
    }
    const [replayFirst, replaySecond] = await Promise.all([
      responses[0].ok() ? responses[0] : confirm(admin, auth, one, firstKey),
      responses[1].ok()
        ? responses[1]
        : confirm(editor, editorAuth, two, secondKey),
    ]);
    expect(replayFirst.status()).toBe(200);
    expect(replaySecond.status()).toBe(200);
    const inserted = await Promise.all(
      [replayFirst, replaySecond].map(
        async (response) => (await response.json()).inserted as number,
      ),
    );
    expect(inserted.sort((a, b) => a - b)).toEqual([50_000, 100_000]);
    expect(await aggregate()).toBe(150_000);
    expect(batchCount()).toBe(2);
    expect(Number(receipts()) - Number(receiptsBefore)).toBe(2);
    console.log(
      JSON.stringify({
        kind: "parallel_reconciled",
        total: 150_000,
        newRows: inserted,
        reads: reads.length,
        peak: disposableDocker(
          "exec",
          "-T",
          "server",
          "grep",
          "^VmHWM:",
          "/proc/1/status",
        ).trim(),
      }),
    );
    await logout(readPage);
  } finally {
    await reader.close();
  }
}
