// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { join } from "node:path";
import { appendFileSync, readFileSync } from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { type Page, type APIResponse } from "@playwright/test";
import {
  expect,
  restartScenarioBackend,
  scenarioContainer,
  observationWindow,
  sampleIntervalMs,
  scenarioDatabase,
  executeScenarioSql,
  test,
} from "./scenario";
import { execute, processError, stage } from "../scripts/e2e-process.mjs";

const password = process.env.HOLOTES_E2E_PASSWORD;
if (!password) throw new Error("Missing ephemeral fixture password");

// Only the x1 runner supplies this file. Never serialize a response, SQL or a log object.
const eventFile = process.env.HOLOTES_E2E_X1_EVENTS;
function saveMeasurements(events: object[]) {
  if (!eventFile) return;
  try {
    appendFileSync(
      eventFile,
      events.map((event) => JSON.stringify(event) + "\n").join(""),
      { mode: 0o600 },
    );
  } catch {
    console.log(JSON.stringify({ kind: "x1_collector_failed" }));
  }
}
function observe(
  operation: string,
  durationMs: number,
  response?: APIResponse,
  detail: {
    series?: number;
    attempt?: number;
    parentMs?: number;
    jobId?: string;
    state?: string;
    lowerMs?: number;
    lost?: boolean;
    rows?: number;
    bytes?: number;
    cancellation?: "client" | "unknown";
  } = {},
) {
  if (!eventFile) return;
  const requestId = response?.headers()["x-request-id"];
  const { jobId, state, ...numbers } = detail;
  const info = test.info();
  saveMeasurements([
    {
      scenario: info.tags.find((tag) => tag.startsWith("@case-"))?.slice(6),
      retry: info.retry,
      operation,
      durationMs,
      ...numbers,
      http: response?.status(),
      requestId:
        requestId && /^[a-f0-9]{32}$/.test(requestId) ? requestId : undefined,
      jobId: jobId && /^[a-f0-9-]{36}$/.test(jobId) ? jobId : undefined,
      state:
        state && /^(queued|running|failed|succeeded)$/.test(state)
          ? state
          : undefined,
    },
  ]);
}

function remaining(deadline: number) {
  const ms = Math.floor(deadline - performance.now());
  if (ms <= 0) throw new Error("Observation window elapsed");
  return ms;
}

// Keep the request's own default cap even at the start of a long poll.
function pollRequest(deadline: number) {
  return Math.min(30_000, remaining(deadline));
}

function observationFailure(
  deadline: number,
  status: unknown,
  error: unknown,
): never {
  console.log(
    JSON.stringify({
      kind: "job_observation_failed",
      windowElapsed: performance.now() >= deadline,
      lastObservedStatus:
        typeof status === "string" &&
        /^(queued|running|failed|succeeded)$/.test(status)
          ? status
          : null,
    }),
  );
  throw error;
}

async function expectCommittedJob(
  db: ReturnType<typeof scenarioDatabase>,
  id: string,
  deadline: number,
) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid job ID");
  let status: string | undefined;
  await expect
    .poll(
      async () => {
        status = await executeScenarioSql(
          db,
          `SELECT status FROM holotes.background_jobs WHERE id='${id}'`,
          deadline,
        );
        return status;
      },
      { timeout: remaining(deadline) },
    )
    .toBe("succeeded")
    .catch((error) => observationFailure(deadline, status, error));
}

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
  const response = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/v1/auth/login") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  expect((await response).status()).toBe(200);
  await expect(page.getByRole("navigation")).toBeVisible();
}

async function clearBankJob(
  page: Page,
  auth: Record<string, string>,
  bodyDeadline: number,
) {
  const profileResponse = await page.request.get("/api/v1/profile");
  expect(profileResponse.status()).toBe(200);
  const profile = (await profileResponse.json()) as {
    id: string;
    current_session_id: string;
  };
  const headers = {
    ...auth,
    "x-expected-user-id": profile.id,
    "x-expected-session-id": profile.current_session_id,
  };
  const scope = await page.request.get("/api/v1/transactions/clear-scope", {
    headers,
  });
  expect(scope.status()).toBe(200);
  const { import_revision } = (await scope.json()) as {
    import_revision: string;
  };
  const admitted = await page.request.delete("/api/v1/transactions/all", {
    headers: { ...headers, "idempotency-key": crypto.randomUUID() },
    data: { import_revision },
  });
  expect(admitted.status()).toBe(202);
  const { id } = (await admitted.json()) as { id: string };
  let terminal:
    { status: string; result?: unknown; error_code?: string } | undefined;
  const deadline = Math.min(bodyDeadline, performance.now() + 100_000);
  await expect
    .poll(
      async () => {
        const response = await page.request.get(
          `/api/v1/transactions/clear-jobs/${id}`,
          { headers, timeout: pollRequest(deadline) },
        );
        expect(response.status()).toBe(200);
        terminal = await response.json();
        return terminal?.status;
      },
      { timeout: remaining(deadline), intervals: [100, 250, 500] },
    )
    .toMatch(/^(succeeded|failed)$/)
    .catch((error) => observationFailure(deadline, terminal?.status, error));
  expect(terminal?.status, JSON.stringify(terminal)).toBe("succeeded");
  return terminal?.result;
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
    throw new Error("Missing disposable Compose project");
  }
  const endpoint = process.env.HOLOTES_E2E_DOCKER_ENDPOINT;
  if (!endpoint || endpoint !== process.env.DOCKER_HOST)
    throw new Error("Missing pinned Docker endpoint");
  let command;
  if (args[0] === "logs" && args.length === 2) {
    command = ["logs", scenarioContainer(args[1]!)];
  } else if (args[0] === "exec" && args[1] === "-T") {
    if (args[2] !== "server") throw new Error("Invalid worker exec service");
    command = ["exec", scenarioContainer("server"), ...args.slice(3)];
  } else throw new Error("Invalid worker Docker operation");
  return {
    executable: process.env.HOLOTES_DOCKER ?? "docker",
    arguments: ["--host", endpoint, ...command],
    phase: `worker Docker ${args[0]}`,
    options: {
      cwd: fileURLToPath(new URL("../../backend/", import.meta.url)),
      joinedGroup: true,
      limit: 8 * 1024 * 1024,
    },
  };
}
async function workerCommand(
  command: ReturnType<typeof disposableCommand>,
  remaining = 45_000,
) {
  const result = await execute(
    command.executable,
    command.arguments,
    command.options,
    stage(Math.min(45_000, remaining)),
    command.phase,
  );
  const path = process.env.HOLOTES_E2E_PROCESS_LOG;
  if (path) {
    const { phase, durationMs, outcome, code, signal, closed } = result;
    await appendFile(
      path,
      JSON.stringify({ phase, durationMs, outcome, code, signal, closed }) +
        "\n",
      { mode: 0o600 },
    );
  }
  if (result.outcome !== "passed") throw processError(result);
  return result;
}
async function disposableDocker(...args: string[]) {
  if (args[0] === "logs") {
    const services = args
      .slice(1)
      .filter((value) => !["--no-color", "--no-log-prefix"].includes(value));
    const results = await Promise.all(
      services.map((service) =>
        workerCommand(disposableCommand(["logs", service])),
      ),
    );
    return results.map(({ stdout, stderr }) => stdout + stderr).join("\n");
  }
  return (await workerCommand(disposableCommand(args))).stdout;
}
async function logFor(id: string | undefined) {
  if (!id) throw new Error("Missing backend request ID");
  const fields = (
    await disposableDocker("logs", "--no-color", "--no-log-prefix", "server")
  )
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
  if (eventFile && /^[a-f0-9]{32}$/.test(id)) {
    const events: object[] = [];
    for (const f of fields) {
      for (const field of [
        "elapsed_ms",
        "parse_ms",
        "queue_wait_ms",
        "begin_ms",
        "lock_wait_ms",
        "commit_ms",
        "facts_ms",
        "links_ms",
      ]) {
        if (
          typeof f?.[field] !== "number" ||
          (field === "elapsed_ms" && f.message !== "http response")
        )
          continue;
        events.push({
          requestId: id,
          operation: field,
          durationMs: f[field],
          http: Number.isInteger(f.status) ? f.status : undefined,
          outcome:
            f.committed === false || f.message === "bank write lock failed"
              ? "error"
              : "completed",
        });
      }
      if (
        f?.message === "bank import chunk" &&
        ["facts", "links", "conflicts", "prepare"].includes(f.stage)
      )
        events.push({
          requestId: id,
          operation: "chunk-" + f.stage,
          durationMs: Number(f.elapsed_us) / 1000,
          chunk: Number(f.chunk_no),
          rows: Number(f.rows),
          bytes: Number(f.payload_bytes),
          outcome: f.ok ? "completed" : "error",
        });
      if (
        f?.message === "bank database failure" &&
        /^[0-9A-Z]{5}$/.test(f.sqlstate)
      )
        events.push({
          requestId: id,
          operation: "sqlFailure",
          sqlstate: f.sqlstate,
        });
    }
    saveMeasurements(events);
  }
  return fields;
}

test("statement, financial totals, RBAC and batch removal @case-banking-statement @phase-functional", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const bodyDeadline = performance.now() + test.info().timeout;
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
  let committedRequest: string | undefined;
  const principal = await workloadJson(page, "/api/v1/profile");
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
        committedRequest = accepted.headers()["x-request-id"];
        expect(committedRequest).toMatch(/^[a-f0-9]{32}$/);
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
      const replayed = await replay;
      expect(replayed.status()).toBe(200);
      expect(replayed.headers()["x-request-id"]).not.toBe(committedRequest);
      await importObservation(
        replayed,
        new URL(firstUrl).pathname.split("/").at(-2)!,
        key,
        "replay",
        principal.id,
        committedRequest,
      );
    },
  });
  expect(key).not.toBe("");
  await page.getByRole("button", { name: "Загрузить другую выписку" }).click();
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Классификация" })
    .click();
  await expect(page.getByText("Незавершённых операций: 877")).toBeVisible();
  await page
    .getByRole("button", { name: "Классифицировать", exact: true })
    .first()
    .click();
  await page
    .getByRole("group", { name: "P&L" })
    .getByLabel("Решение")
    .selectOption("true");
  await page
    .getByRole("group", { name: "P&L" })
    .getByLabel("Категория")
    .selectOption({ label: "Выручка" });
  await page
    .getByRole("group", { name: "ДДС" })
    .getByLabel("Решение")
    .selectOption("false");
  await page.getByLabel("Комментарий").fill("Синтетический пример");
  await page
    .getByRole("button", { name: "Сохранить и перейти к следующей" })
    .click();
  await expect(page.getByText("Незавершённых операций: 876")).toBeVisible();
  await expect(page.getByLabel("Комментарий")).toHaveValue("");
  const queueBefore = await (
    await page.request.get("/api/v1/classifications?size=25")
  ).json();
  const lastId = queueBefore.items[24].id;
  await page
    .getByRole("button", { name: "Классифицировать", exact: true })
    .last()
    .click();
  await page
    .getByRole("button", { name: "Исключить из обоих отчётов" })
    .click();
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      response.url().endsWith(`/classifications/${lastId}`),
  );
  await page
    .getByRole("button", { name: "Сохранить и перейти к следующей" })
    .click();
  expect((await saved).status()).toBe(200);
  await expect(page.getByText("Незавершённых операций: 875")).toBeVisible();
  await expect(page.getByLabel("Комментарий")).toBeVisible();
  await page.getByLabel("Дата проведения с").fill("2024-08-01");
  await page.getByLabel("Дата проведения по").fill("2026-07-31");
  await page.getByLabel("Направление").selectOption("income");
  await page.getByRole("button", { name: "Применить фильтры" }).click();
  const filteredUrl =
    "/api/v1/classifications?size=25&pending_only=true&start=2024-08-01&end=2026-07-31&direction=income";
  const filterDeadline = Math.min(bodyDeadline, performance.now() + 5000);
  await expect
    .poll(
      async () => {
        const response = await page.request.get(filteredUrl, {
          timeout: remaining(filterDeadline),
        });
        expect(response.status()).toBe(200);
        return (await response.json()).metrics.count;
      },
      { timeout: remaining(filterDeadline) },
    )
    .not.toBe("0");
  await page.getByRole("button", { name: "Далее" }).click();
  await page.getByRole("button", { name: "Назад" }).click();
  await page
    .getByRole("button", { name: "Классифицировать", exact: true })
    .first()
    .click();
  await page
    .getByRole("button", { name: "Исключить из обоих отчётов" })
    .click();
  const filteredRefresh = page.waitForResponse(
    (response) =>
      response.url().includes("/classifications?") &&
      response.url().includes("direction=income") &&
      response.status() === 200,
  );
  await page
    .getByRole("button", { name: "Сохранить и перейти к следующей" })
    .click();
  await filteredRefresh;
  await expect(page.getByLabel("Комментарий")).toBeVisible();
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Правила" })
    .click();
  await page.getByLabel("Название", { exact: true }).fill("Тестовое правило");
  await page
    .getByLabel("Значение для поиска")
    .fill("__synthetic_no_match_8c7d__");
  await page
    .getByRole("group", { name: "P&L" })
    .getByLabel("Решение")
    .selectOption("false");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(
    page.getByRole("row").filter({ hasText: "Тестовое правило" }),
  ).toBeVisible();
  const application = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/rules/apply" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Применить правила" }).click();
  expect((await application).status()).toBe(202);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Применение правил завершено." }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(
    page.getByRole("status").filter({ hasText: "совпадений: 0" }),
  ).toBeVisible();
  const downloaded = page.waitForEvent("download");
  await page.getByRole("link", { name: "Скачать правила JSON" }).click();
  const savedConfig = await (await downloaded).path();
  expect(savedConfig).not.toBeNull();
  await page
    .getByLabel("Файл правил JSON, не более 1 МиБ")
    .setInputFiles(savedConfig!);
  await page.getByRole("button", { name: "Проверить файл" }).click();
  await expect(page.getByText(/повторов в базе: 1/)).toBeVisible();
  await page.getByRole("button", { name: "Подтвердить импорт" }).click();
  await expect(page.getByText(/повторов в базе: 1/)).not.toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await page
    .getByRole("row")
    .filter({ hasText: "Тестовое правило" })
    .getByRole("button", { name: "Удалить" })
    .click();
  await expect(
    page.getByRole("row").filter({ hasText: "Тестовое правило" }),
  ).not.toBeVisible();
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Импорт" })
    .click();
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
  await restartScenarioBackend();
  const readyDeadline = Math.min(bodyDeadline, performance.now() + 25_000);
  await expect
    .poll(
      async () =>
        page.request
          .get("/health/ready", { timeout: remaining(readyDeadline) })
          .then(
            (response) => response.status(),
            () => 0,
          ),
      {
        timeout: remaining(readyDeadline),
      },
    )
    .toBe(200);
  await retry();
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
  const cards = page.getByRole("list", {
    name: "Строки банковских операций",
  });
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
  const logs = await disposableDocker("logs", "--no-color", "server", "web");
  for (const text of [
    "DEMO-START",
    "40802810999900000001",
    "9901000001",
    "tbank_demo_statement.csv",
  ])
    expect(logs).not.toContain(text);
  await logout(page);
});

// Only per-table digests leave the disposable database. Each row, including
// duplicate rows, contributes a fixed-width digest in deterministic order.
async function recordScope(phase: string) {
  const sources = [
    "e2e_file_fingerprints",
    "classification_rule_applications",
    "classification_rules",
    "categories",
    "bank_transactions",
    "import_batches",
    "import_batch_operations",
    "classifications",
    "bank_import_revision",
    "classification_job_candidates",
    "command_receipts",
    "audit_events",
  ];
  const historyFilter: Record<string, string> = {
    command_receipts: "WHERE operation <> 'clear_bank'",
    audit_events: "WHERE action='bank_import_confirmed'",
  };
  const fields = sources.map(
    (table) => `'${table}',(SELECT json_build_object('rows',count(*)::text,
    'digest',encode(sha256(convert_to(coalesce(string_agg(h,'' ORDER BY h COLLATE "C"),''),'UTF8')),'hex'))
    FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') h FROM holotes.${table} t ${historyFilter[table] ?? ""}) d)`,
  );
  const started = performance.now();
  const scope = await executeScenarioSql(
    scenarioDatabase(),
    `SELECT json_build_object(${fields.join(",")},
    'money',(SELECT json_agg(x ORDER BY currency_code) FROM
      (SELECT currency_code,sum(signed_amount_minor)::text AS minor,count(*)::text AS rows
       FROM holotes.bank_transactions GROUP BY currency_code) x),
    'rules_audit',(SELECT count(*) FROM holotes.audit_events WHERE action='rules_applied'))`,
  );
  console.log(
    JSON.stringify({
      kind: "scope_observation",
      phase,
      observerMs: performance.now() - started,
      scope: JSON.parse(scope),
    }),
  );
  return JSON.parse(scope) as Record<
    string,
    { rows: string; digest: string }
  > & {
    money: unknown;
    rules_audit: number;
  };
}

function expectRub(money: unknown, rows: number) {
  expect(money).toEqual(
    rows === 0
      ? null
      : [
          {
            currency_code: "RUB",
            rows: String(rows),
            minor: String(BigInt(rows) * 100n),
          },
        ],
  );
}

async function importObservation(
  response: Pick<APIResponse, "status" | "headers" | "json">,
  preview: string,
  key: string,
  phase: "normal" | "injected-lock" | "parallel" | "replay",
  actor?: string,
  originalRequest?: string,
  financial?: {
    candidate: {
      id: string;
      raw_rows: number;
      received: number;
      errors: unknown[];
    };
    rows: number;
    cumulativeRows: number;
    cumulativeBatches: number;
    marker: string;
  },
) {
  const status = response.status();
  const rawId = response.headers()["x-request-id"];
  const requestId = rawId && /^[a-f0-9]{32}$/.test(rawId) ? rawId : null;
  const payload: unknown = await response.json().catch(() => null);
  const code =
    payload &&
    typeof payload === "object" &&
    "code" in payload &&
    typeof payload.code === "string" &&
    /^[a-z_]{1,64}$/.test(payload.code)
      ? payload.code
      : null;
  const unexpected =
    phase !== "injected-lock" && [429, 503, 504].includes(status);
  const event = {
    kind: "import_attempt",
    phase,
    preview,
    key,
    status,
    code,
    requestId,
    unexpected,
  };
  console.log(JSON.stringify(event));
  if (!/^[a-f0-9-]{36}$/.test(preview) || !/^[a-f0-9-]{36}$/.test(key))
    throw new Error("Missing import correlation identity");
  const financialSql =
    financial && status === 200
      ? `,'financial',json_build_object(
        'facts',(SELECT json_build_object(
          'count',count(*)::text,
          'unique',count(DISTINCT source_hash)::text,
          'minor',coalesce(sum(signed_amount_minor),0)::text,
          'currency',min(currency_code),
          'series_count',count(*) FILTER (WHERE source_fields->>'description' LIKE '${financial.marker}-%')::text
        ) FROM holotes.bank_transactions),
        'history_count',(SELECT count(*)::text FROM holotes.import_batches),
        'batch',(SELECT json_build_object('preview',preview_id::text,'received',received,'inserted',inserted)
          FROM holotes.import_batches WHERE preview_id='${preview}'),
        'links',(SELECT count(*)::text FROM holotes.import_batch_operations l
          JOIN holotes.import_batches b ON b.id=l.batch_id WHERE b.preview_id='${preview}'),
        'receipt_count',(SELECT count(*)::text FROM holotes.command_receipts
          WHERE operation='confirm_import' AND idempotency_key='${key}'),
        'audit_count',(SELECT count(*)::text FROM holotes.audit_events a
          JOIN holotes.import_batches b ON b.id=a.bank_batch_id
          WHERE a.action='bank_import_confirmed' AND b.preview_id='${preview}')
      )`
      : "";
  // A missing receipt is an observation at this instant, never proof of rollback.
  const sql = await executeScenarioSql(
    scenarioDatabase(),
    `SELECT json_build_object(
    'at',clock_timestamp(),
    'receipts',(SELECT json_agg(json_build_object('actor',r.actor_id,'result',r.result,
      'batch',b.id,'preview',b.preview_id,'audit_request',a.request_id,'audit_actor',a.actor_id))
      FROM holotes.command_receipts r LEFT JOIN holotes.import_batches b ON b.id::text=r.result->>'id'
      LEFT JOIN holotes.audit_events a ON a.bank_batch_id=b.id AND a.action='bank_import_confirmed'
      WHERE r.operation='confirm_import' AND r.idempotency_key='${key}'),
    'batches',(SELECT json_agg(id) FROM holotes.import_batches WHERE preview_id='${preview}'),
    'request_audits',(SELECT json_agg(bank_batch_id) FROM holotes.audit_events
       WHERE request_id=${requestId ? "'" + requestId + "'" : "NULL"} AND action='bank_import_confirmed')${financialSql})`,
  );
  console.log(
    JSON.stringify({
      ...event,
      kind: "import_sql",
      observation: JSON.parse(sql),
    }),
  );
  if (!requestId) throw new Error("Missing import request ID, HTTP " + status);
  const observation = JSON.parse(sql);
  if (status === 200) {
    expect(observation.receipts).toHaveLength(1);
    const [receipt] = observation.receipts;
    expect(receipt.result).toEqual(payload);
    expect(receipt.actor).toMatch(/^[a-f0-9-]{36}$/);
    if (actor) expect(receipt.actor).toBe(actor);
    if (originalRequest) expect(receipt.audit_request).toBe(originalRequest);
    expect(receipt.audit_actor).toBe(receipt.actor);
    expect(receipt.preview).toBe(preview);
    expect(receipt.batch).toBe(receipt.result.id);
    expect(observation.batches).toEqual([receipt.batch]);
    expect(receipt.audit_request).toMatch(/^[a-f0-9]{32}$/);
    if (phase !== "replay") expect(receipt.audit_request).toBe(requestId);
    expect(observation.request_audits).toEqual(
      receipt.audit_request === requestId ? [receipt.batch] : null,
    );
    if (financial)
      assertSuccessfulImportFinancials(
        observation.financial,
        payload,
        financial.candidate,
        financial.rows,
        financial.cumulativeRows,
        financial.cumulativeBatches,
      );
  } else if (phase === "injected-lock") {
    expect(observation).toMatchObject({
      receipts: null,
      batches: null,
      request_audits: null,
    });
  }
  return unexpected;
}

async function workloadJson(page: Page, path: string) {
  const response = await page.request.get(path);
  if (response.status() !== 200)
    throw new Error(
      `GET ${path}: HTTP ${response.status()} request ${response.headers()["x-request-id"] ?? "unknown"}`,
    );
  return response.json();
}

const importSeries = [
  [1, 10_000, 0],
  [2, 100_000, 0],
  [3, 100_000, 0],
  [4, 100_000, 290],
] as const;

function syntheticImport(run: number, count: number, padding: number) {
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
  return { data, marker };
}

type ConfirmImportResult = {
  id: string;
  received: number;
  inserted: number;
  duplicates: number;
};

type ImportFinancialSnapshot = {
  facts: {
    count: string;
    unique: string;
    minor: string;
    currency: string;
    series_count: string;
  };
  batch: { preview: string; received: number; inserted: number };
  links: string;
  receipt_count: string;
  audit_count: string;
  history_count: string;
};

function assertSuccessfulImportFinancials(
  financial: ImportFinancialSnapshot,
  payload: unknown,
  candidate: {
    id: string;
    raw_rows: number;
    received: number;
    errors: unknown[];
  },
  rows: number,
  cumulativeRows: number,
  cumulativeBatches: number,
) {
  const result = payload as ConfirmImportResult;
  expect(candidate.raw_rows).toBe(rows);
  expect(candidate.received).toBe(rows);
  expect(candidate.errors).toEqual([]);
  expect(result).toMatchObject({
    received: rows,
    inserted: rows,
    duplicates: 0,
  });
  expect(result.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(financial.facts).toEqual({
    count: String(cumulativeRows),
    unique: String(cumulativeRows),
    minor: String(BigInt(cumulativeRows) * 100n),
    currency: "RUB",
    series_count: String(rows),
  });
  expect(financial.batch).toEqual({
    preview: candidate.id,
    received: rows,
    inserted: rows,
  });
  expect(financial.links).toBe(String(rows));
  expect(financial.receipt_count).toBe("1");
  expect(financial.audit_count).toBe("1");
  expect(financial.history_count).toBe(String(cumulativeBatches));
}

// Collector budgets are independent of the product and of barrier work.
const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

test("release import measurements @case-import-measurements @phase-import", async ({
  page,
  browser,
}) => {
  const benchmark = process.env.HOLOTES_BANK_BENCH;
  test.skip(
    benchmark !== "1" && benchmark !== "heavy",
    "Opt-in performance run",
  );
  test.setTimeout(480_000);
  const bodyDeadline = performance.now() + test.info().timeout;
  const database = scenarioDatabase();
  await login(page, "e2e-admin");
  const origin = new URL(page.url()).origin;
  const token = (await workloadJson(page, "/api/v1/auth/csrf")).csrf_token;
  const auth = { "x-csrf-token": token, origin };
  const user = "bank-e2e-bench-reader";
  const principal = await workloadJson(page, "/api/v1/profile");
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
    for (const [run, count, padding] of importSeries) {
      if (benchmark === "heavy" && run !== 4) continue;
      const { data, marker } = syntheticImport(run, count, padding);
      const start = performance.now();
      const previewRequest = page.request.post("/api/v1/imports/previews", {
        headers: {
          ...auth,
          "x-filename": "synthetic.csv",
          "content-type": "application/octet-stream",
        },
        data,
        timeout: 100_000,
      });
      if (eventFile)
        void previewRequest.catch(() =>
          observe("preview", performance.now() - start, undefined, {
            series: run,
            rows: count,
            bytes: data.length,
            lost: true,
            cancellation: "unknown",
          }),
        );
      const preview = await previewRequest;
      observe("preview", performance.now() - start, preview, {
        series: run,
        rows: count,
        bytes: data.length,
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
      const commit = (attempt: number, started: number) => {
        const request = page.request.post(
          "/api/v1/imports/previews/" + candidate.id + "/confirm",
          {
            headers: { ...auth, "idempotency-key": key },
            timeout: 100_000,
          },
        );
        if (eventFile)
          void request.then(
            (response) =>
              observe("confirm", performance.now() - started, response, {
                series: run,
                attempt,
                rows: count,
                bytes: data.length,
              }),
            () =>
              observe("confirm", performance.now() - started, undefined, {
                series: run,
                attempt,
                rows: count,
                bytes: data.length,
                lost: true,
                cancellation: "unknown",
              }),
          );
        return request;
      };
      let [confirmed] = await Promise.all([
        commit(1, confirmationStarted).finally(() => {
          confirmMs = performance.now() - confirmationStarted;
          confirming = false;
        }),
        (async () => {
          while (confirming) {
            const begin = performance.now();
            expect(
              (
                await reader.request.get("/api/v1/profile", {
                  timeout: 10_000,
                })
              ).status(),
            ).toBe(200);
            timings.push(performance.now() - begin);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        })(),
      ]);
      if (eventFile)
        for (const ms of timings)
          observe("profile", ms, undefined, { series: run });
      const financial = {
        candidate,
        rows: count,
        cumulativeRows: count,
        cumulativeBatches: 1,
        marker,
      };
      const unexpected = await importObservation(
        confirmed,
        candidate.id,
        key,
        "normal",
        principal.id,
        undefined,
        financial,
      );
      if (!confirmed.ok()) {
        const requestId = confirmed.headers()["x-request-id"];
        const diagnostic = await logFor(requestId);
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
        confirmed = await commit(2, retryStarted);
        const replayMs = performance.now() - retryStarted;
        confirmMs += replayMs;
        await importObservation(
          confirmed,
          candidate.id,
          key,
          "replay",
          principal.id,
          undefined,
          financial,
        );
      }
      expect(confirmed.status()).toBe(200);
      expect((await confirmed.json()).inserted).toBe(count);
      const pageStarted = performance.now();
      const entries = await reader.request.get("/api/v1/transactions?size=50");
      expect(entries.status()).toBe(200);
      expect((await entries.json()).total).toBe(count);
      const pageMs = performance.now() - pageStarted;
      const memory = (
        await disposableDocker(
          "exec",
          "-T",
          "server",
          "grep",
          "^VmHWM:",
          "/proc/1/status",
        )
      ).trim();
      const sql = async (query: string) =>
        JSON.parse(
          await executeScenarioSql(
            database,
            "EXPLAIN (ANALYZE,FORMAT JSON) " + query,
          ),
        )[0]["Execution Time"];
      const aggregateMs = await sql(
        "SELECT count(*),sum(signed_amount_minor) FROM holotes.bank_transactions",
      );
      const indexPageMs = await sql(
        "SELECT id,posted_at FROM holotes.bank_transactions ORDER BY posted_at DESC,id DESC LIMIT 50",
      );
      const logs = await disposableDocker(
        "logs",
        "--no-color",
        "--no-log-prefix",
        "server",
      );
      expect(logs).not.toContain(marker);
      const previewLog = await logFor(preview.headers()["x-request-id"]);
      const confirmationLog = await logFor(confirmed.headers()["x-request-id"]);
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
      const deleted = await clearBankJob(page, auth, bodyDeadline);
      const cleanupMs = performance.now() - cleanupStarted;
      observe("importCleanup", cleanupMs, undefined, { series: run });
      expect(deleted).toEqual({
        batches: 1,
        transactions: count,
      });
      console.log(
        JSON.stringify({ kind: "bench_cleanup_complete", run, cleanupMs }),
      );
      if (unexpected)
        throw new Error(
          "Unexpected import availability failure despite recovery",
        );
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

    await parallelConfirmations(page, reader, auth, bodyDeadline);
  } finally {
    await context.close();
    await logout(page);
  }
});

test("standard import performance baseline @case-import-performance-standard @phase-import", async ({
  page,
  browser,
}) => {
  const benchmark = process.env.HOLOTES_BANK_BENCH;
  test.skip(benchmark !== "1", "Opt-in standard import performance run");
  test.setTimeout(480_000);
  await login(page, "e2e-admin");
  const origin = new URL(page.url()).origin;
  const token = (await workloadJson(page, "/api/v1/auth/csrf")).csrf_token;
  const auth = { "x-csrf-token": token, origin };
  const user = "bank-e2e-bench-reader";
  const principal = await workloadJson(page, "/api/v1/profile");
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
    let cumulativeRows = 0;
    for (const [run, count, padding] of importSeries) {
      const { data, marker } = syntheticImport(run, count, padding);
      cumulativeRows += count;
      // Client observation stays ×1; the diagnostic Bank server budget is independent.
      const requestTimeout = 100_000;
      const started = performance.now();
      const previewRequest = page.request.post("/api/v1/imports/previews", {
        headers: {
          ...auth,
          "x-filename": "synthetic.csv",
          "content-type": "application/octet-stream",
        },
        data,
        timeout: requestTimeout,
      });
      if (eventFile)
        void previewRequest.catch(() =>
          observe("preview", performance.now() - started, undefined, {
            series: run,
            rows: count,
            bytes: data.length,
            lost: true,
            cancellation: "unknown",
          }),
        );
      const preview = await previewRequest;
      observe("preview", performance.now() - started, preview, {
        series: run,
        rows: count,
        bytes: data.length,
      });
      expect(preview.status()).toBe(201);
      const candidate = await preview.json();
      expect(candidate.raw_rows).toBe(count);
      expect(candidate.received).toBe(count);
      expect(candidate.errors).toEqual([]);

      const key = crypto.randomUUID();
      const confirmStarted = performance.now();
      let confirming = true;
      const confirmRequest = page.request.post(
        `/api/v1/imports/previews/${candidate.id}/confirm`,
        {
          headers: { ...auth, "idempotency-key": key },
          timeout: requestTimeout,
        },
      );
      if (eventFile)
        void confirmRequest.then(
          (response) =>
            observe("confirm", performance.now() - confirmStarted, response, {
              series: run,
              attempt: 1,
              rows: count,
              bytes: data.length,
            }),
          () =>
            observe("confirm", performance.now() - confirmStarted, undefined, {
              series: run,
              attempt: 1,
              rows: count,
              bytes: data.length,
              lost: true,
              cancellation: "unknown",
            }),
        );
      const [confirmed, reads] = await Promise.all([
        confirmRequest.finally(() => {
          confirming = false;
        }),
        (async () => {
          const durations: number[] = [];
          while (confirming) {
            const profileStarted = performance.now();
            expect(
              (
                await reader.request.get("/api/v1/profile", {
                  timeout: 10_000,
                })
              ).status(),
            ).toBe(200);
            durations.push(performance.now() - profileStarted);
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          return durations;
        })(),
      ]);
      if (eventFile)
        for (const durationMs of reads)
          observe("profile", durationMs, undefined, { series: run });
      const unexpected = await importObservation(
        confirmed,
        candidate.id,
        key,
        "normal",
        principal.id,
        undefined,
        {
          candidate,
          rows: count,
          cumulativeRows,
          cumulativeBatches: run,
          marker,
        },
      );
      if (unexpected || !confirmed.ok()) {
        console.log(
          JSON.stringify({
            kind: "import_correctness",
            scenario: "import-performance-standard",
            series: run,
            status: "INCONCLUSIVE",
            reason: "confirm outcome requires inspection; no replay was sent",
          }),
        );
        throw new Error("INCONCLUSIVE: confirm was not replayed");
      }
      expect(confirmed.status()).toBe(200);
      const completed = await confirmed.json();
      expect(completed.inserted).toBe(count);
      const entries = await reader.request.get("/api/v1/transactions?size=50");
      expect(entries.status()).toBe(200);
      expect((await entries.json()).total).toBe(cumulativeRows);
      console.log(
        JSON.stringify({
          run,
          count,
          bytes: data.length,
          readCount: reads.length,
        }),
      );
    }
  } finally {
    await context.close();
    await logout(page);
  }
});

for (const fault of [
  "cancel",
  "stop",
  "timeout",
  "invalid-release",
  "release-stop",
] as const) {
  test(`controlled first attempt ${fault} @case-c2-worker-${fault} @phase-functional`, async ({
    page,
    scenario: barrier,
  }) => {
    test.setTimeout(180_000);
    const bodyDeadline = performance.now() + test.info().timeout;
    if (!barrier) throw new Error("Missing controlled worker");
    await login(page, "e2e-admin");
    const profile = await workloadJson(page, "/api/v1/profile");
    const headers = {
      origin: new URL(page.url()).origin,
      "x-csrf-token": (await workloadJson(page, "/api/v1/auth/csrf"))
        .csrf_token,
      "x-expected-user-id": profile.id,
      "x-expected-session-id": profile.current_session_id,
    };
    const preview = await page.request.post("/api/v1/imports/previews", {
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "x-filename": "worker.csv",
      },
      data: Buffer.from(
        "Номер счёта;Дебет/Кредит;Дата проведения;Сумма в валюте счёта;Валюта счёта;Описание операции\n1;Кредит;01.08.2024;1;643;worker\n",
      ),
    });
    expect(preview.status()).toBe(201);
    const imported = await page.request.post(
      `/api/v1/imports/previews/${(await preview.json()).id}/confirm`,
      {
        headers: { ...headers, "idempotency-key": crypto.randomUUID() },
      },
    );
    expect(imported.status()).toBe(200);
    const before = await recordScope("controlled-before");
    const response = await page.request.post("/api/v1/rules/apply", {
      headers: { ...headers, "idempotency-key": crypto.randomUUID() },
      data: {},
    });
    expect(response.status()).toBe(202);
    const { id } = await response.json();
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    const pid = await barrier.waitReady(id);
    const db = scenarioDatabase();
    expect(
      await executeScenarioSql(
        db,
        `SELECT state,xact_start IS NULL,
      NOT EXISTS(SELECT FROM pg_locks WHERE pid=${pid})
      FROM pg_stat_activity WHERE datname=current_database() AND usename='holotes_runtime'
        AND pid=${pid}`,
        barrier.workDeadline,
      ),
    ).toBe("idle|t|t");
    if (fault === "release-stop") {
      await barrier.release();
      await barrier.verifyReleased();
      // Ack is a decision, not a commit. Establish the order with an independent reader.
      const commitDeadline = Math.min(bodyDeadline, performance.now() + 30000);
      await expectCommittedJob(db, id, commitDeadline);
      expect(await barrier.stopAndObserve()).toBe("released");
      expect(
        await executeScenarioSql(
          db,
          `SELECT attempts,lease_token IS NULL,lease_until IS NULL,
        result=jsonb_build_object('checked',1,'matched',0,'unmatched',1,'skipped_deleted',0,'skipped_changed',0),
        (SELECT count(*) FROM holotes.audit_events WHERE action='rules_applied' AND actor_id=j.actor_id),
        (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename='holotes_runtime')
        FROM holotes.background_jobs j WHERE id='${id}' AND status='succeeded'`,
        ),
      ).toBe("1|t|t|t|1|0");
      const after = await recordScope("controlled-committed");
      expect(after.classification_job_candidates?.rows).toBe("1");
      expect(after).toEqual({
        ...before,
        rules_audit: 1,
        classification_job_candidates: after.classification_job_candidates,
      });
      return;
    }
    if (fault === "cancel") await barrier.cancel();
    else {
      if (fault === "invalid-release")
        await writeFile(join(barrier.directory, "release"), "invalid\n", {
          flag: "wx",
          mode: 0o600,
        });
      const expected = fault === "stop" ? "stopped" : fault.replace("-", "_");
      if (fault !== "stop") expect(await barrier.rejection()).toBe(expected);
      expect(await barrier.stopAndObserve()).toBe(expected);
    }
    expect(
      await executeScenarioSql(
        db,
        `SELECT status,attempts,lease_token IS NULL,lease_until IS NULL,
      snapshot_at IS NOT NULL,result IS NULL,finished_at IS NULL,
      (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename='holotes_runtime')
      FROM holotes.background_jobs WHERE id='${id}'`,
      ),
    ).toBe("queued|1|t|t|t|t|t|0");
    const after = await recordScope("controlled-stopped");
    expect(after.classification_job_candidates?.rows).toBe("1");
    expect(after).toEqual({
      ...before,
      classification_job_candidates: after.classification_job_candidates,
    });
  });
}

for (const scenario of ["boundary", "concurrent", "capacity"] as const) {
  test(`release rule measurements: ${scenario} @case-rules-${scenario} @phase-rules`, async ({
    page,
    browser,
    scenario: barrier,
  }) => {
    test.skip(
      process.env.HOLOTES_RULE_BENCH !== "1",
      "Opt-in synthetic performance run",
    );
    test.setTimeout(480_000);
    const bodyDeadline = performance.now() + test.info().timeout;
    if ((scenario === "concurrent") !== Boolean(barrier))
      throw new Error("Only rules-concurrent requires the test barrier");
    const execution = barrier ? "controlled_test_pause" : "standard_runtime";
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const competingKey = "00000000-0000-4000-8000-000000000001";
    const database = scenarioDatabase();
    await login(page, "e2e-admin");
    const origin = new URL(page.url()).origin;
    const token = (await workloadJson(page, "/api/v1/auth/csrf")).csrf_token;
    const auth = { "x-csrf-token": token, origin };
    const profile = (await workloadJson(page, "/api/v1/profile")) as {
      id: string;
      current_session_id: string;
    };
    const jobAuth = {
      ...auth,
      "x-expected-user-id": profile.id,
      "x-expected-session-id": profile.current_session_id,
    };
    const user = `rules-bench-${scenario}`;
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
      {
        const count = 100_000;
        const marker = `isolated-rule-bench-${scenario}`;
        const competingDescription = barrier
          ? `${marker}-competing`
          : `competing-${scenario}`;
        const header =
          "Номер счёта;Дебет/Кредит;Дата проведения;Сумма в валюте счёта;Валюта счёта;Описание операции\n";
        const bytes = Buffer.from(
          header +
            Array.from(
              { length: count },
              (_, i) => `1;Кредит;01.08.2024;1;643;${marker}-${i}\n`,
            ).join(""),
        );
        const preview = await page.request.post("/api/v1/imports/previews", {
          headers: {
            ...auth,
            "x-filename": "synthetic.csv",
            "content-type": "application/octet-stream",
          },
          data: bytes,
          timeout: 100_000,
        });
        expect(preview.status()).toBe(201);
        const id = (await preview.json()).id;
        const imported = await page.request.post(
          `/api/v1/imports/previews/${id}/confirm`,
          {
            headers: { ...auth, "idempotency-key": crypto.randomUUID() },
            timeout: 100_000,
          },
        );
        expect(imported.status()).toBe(200);
        expect((await imported.json()).inserted).toBe(count);
        const ids: string[] = [];
        for (const [priority, comparison, value] of [
          [10, "equals", `${marker}-0`],
          [1, "contains", marker],
        ] as const) {
          const response = await page.request.post("/api/v1/rules", {
            headers: { ...auth, "idempotency-key": crypto.randomUUID() },
            data: {
              name: `benchmark-${priority}`,
              priority,
              is_active: true,
              direction_filter: "any",
              match_field: "description",
              match_type: comparison,
              match_value: value,
              amount_operator: "any",
              amount_value_minor: null,
              amount_value_to_minor: null,
              pnl_include: false,
              pnl_category_id: null,
              cf_include: false,
              cf_category_id: null,
            },
          });
          expect(response.status()).toBe(201);
          ids.push((await response.json()).id);
        }
        const competingPreview = await page.request.post(
          "/api/v1/imports/previews",
          {
            headers: {
              ...auth,
              "x-filename": "competing.csv",
              "content-type": "application/octet-stream",
            },
            data: Buffer.from(
              header + `2;Кредит;02.08.2024;1;643;${competingDescription}\n`,
            ),
            timeout: 100_000,
          },
        );
        expect(competingPreview.status()).toBe(201);
        const { id: competingId } = (await competingPreview.json()) as {
          id: string;
        };
        expect(competingId).toMatch(uuid);
        const confirmCompeting = async (key: string, timeout = 100_000) => {
          const before = performance.now();
          const response = await page.request.post(
            `/api/v1/imports/previews/${competingId}/confirm`,
            {
              headers: { ...auth, "idempotency-key": key },
              timeout,
            },
          );
          const requestId = response.headers()["x-request-id"];
          expect(
            response.status(),
            `Competing confirm request ${requestId}`,
          ).toBe(200);
          const result = (await response.json()) as {
            id: string;
            inserted: number;
          };
          expect(result.inserted).toBe(1);
          return {
            result,
            requestId,
            durationMs: performance.now() - before,
          };
        };
        if (scenario === "capacity")
          await confirmCompeting(crypto.randomUUID());
        const before = await recordScope(`rules-${scenario}-before`);
        expectRub(before.money, scenario === "capacity" ? count + 1 : count);
        const sqlMetricsQuery =
          "SELECT row_to_json(s) FROM (SELECT xact_commit,xact_rollback,blks_read,blks_hit,tup_returned,tup_fetched,tup_inserted,tup_updated,tup_deleted FROM pg_stat_database WHERE datname=current_database()) s";
        const sqlMetrics = async () =>
          JSON.parse(await executeScenarioSql(database, sqlMetricsQuery));
        const sqlBefore = await sqlMetrics();
        const db = async (sql: string, diagnosticsDeadline?: number) => {
          return executeScenarioSql(database, sql, diagnosticsDeadline);
        };
        expect(await db("SELECT count(*) FROM holotes.bank_transactions")).toBe(
          String(count + (scenario === "capacity" ? 1 : 0)),
        );
        const observers = observationWindow();
        let running = true;
        const reads: number[] = [];
        const samples: {
          atMs: number;
          memory: string;
          cpuTicks: number;
          observerMs: number;
        }[] = [];
        const start = performance.now();
        const pollingErrors: { status: number; code: string | null }[] = [];
        let acceptedId: string | null = null;
        let primaryError: unknown;
        let competingMs: number | null = null;
        let overlapConfirmed: boolean | null = null;
        let competingRequestId: string | undefined;
        let competingTransactionId: string | undefined;
        const readLoop = (async () => {
          while (running) {
            const before = performance.now();
            const response = await reader.request.get("/api/v1/profile", {
              timeout: observers.timeout(),
            });
            if (response.status() !== 200)
              throw new Error(
                JSON.stringify({
                  request: "GET /api/v1/profile",
                  status: response.status(),
                  requestId: response.headers()["x-request-id"] ?? null,
                  durationMs: performance.now() - before,
                }),
              );
            reads.push(performance.now() - before);
            await pause(25);
          }
        })();
        // Observe rejected collectors immediately; rethrow after all diagnostics.
        void readLoop.catch(() => {});
        const sampleLoop = (async () => {
          while (running) {
            const command = disposableCommand([
              "exec",
              "-T",
              "server",
              "sh",
              "-c",
              "cat /proc/1/status; echo __STAT__; cat /proc/1/stat",
            ]);
            const sampling = performance.now();
            const { stdout } = await workerCommand(
              command,
              observers.timeout(),
            );
            const [status, stat] = stdout.split("__STAT__");
            if (!status || !stat)
              throw new Error("Missing backend process sample");
            // Linux /proc/<pid>/stat fields 14 and 15 are user/system CPU ticks.
            const cpuFields = stat
              .slice(stat.lastIndexOf(")") + 2)
              .split(/\s+/);
            const cpuTicks = Number(cpuFields[11]) + Number(cpuFields[12]);
            if (!Number.isSafeInteger(cpuTicks))
              throw new Error("Invalid CPU sample");
            const memory = status
              .split("\n")
              .filter((line) => /^Vm(RSS|HWM):/.test(line))
              .join("; ");
            if (!memory.includes("VmRSS:") || !memory.includes("VmHWM:"))
              throw new Error("Missing backend memory sample");
            samples.push({
              atMs: performance.now() - start,
              memory,
              cpuTicks,
              observerMs: performance.now() - sampling,
            });
            await pause(sampleIntervalMs);
          }
        })();
        void sampleLoop.catch(() => {});
        try {
          const jobKey = crypto.randomUUID();
          const submitStart = performance.now();
          const applied = await page.request.post("/api/v1/rules/apply", {
            headers: { ...jobAuth, "idempotency-key": jobKey },
            data: {},
            timeout: 100_000,
          });
          const enqueueMs = performance.now() - start;
          observe("rulesEnqueue", performance.now() - submitStart, applied);
          expect(applied.status()).toBe(202);
          const accepted = (await applied.json()) as { id: string };
          expect(accepted.id).toMatch(uuid);
          acceptedId = accepted.id;
          if (barrier) {
            const snapshotPid = await barrier.waitReady(accepted.id);
            barrier.remaining("snapshot_sql");
            // The PID identifies the snapshot session. Other pool clients can
            // borrow it after commit. The single-connection Rust test proves reuse.
            const { revision, worker, ...snapshot } = JSON.parse(
              await db(
                `
                SELECT row_to_json(s) FROM (
                  SELECT j.status, j.attempts, j.snapshot_at IS NOT NULL AS snapshot,
                    j.result, (SELECT count(*) FROM holotes.classification_job_candidates
                      WHERE job_id=j.id) AS candidates,
                    (SELECT count(*) FROM holotes.classifications) AS classifications,
                    (SELECT count(*) FROM holotes.classification_rule_applications) AS history,
                    (SELECT count(*) FROM holotes.audit_events WHERE action='rules_applied') AS audit,
                    (SELECT count(*) FROM pg_locks
                      WHERE pid=${snapshotPid} AND granted AND locktype='advisory' AND objsubid=1
                        AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
                        AND ((classid::bigint << 32) | objid::bigint)
                          IN (725619047113,725619047114)) AS locks,
                    json_build_object('pid',${snapshotPid},'observed_at',clock_timestamp(),
                       'session',(SELECT json_build_object('state',state,'xact_start',xact_start,
                         'backend_start',backend_start,'role',usename)
                         FROM pg_stat_activity WHERE datname=current_database() AND pid=${snapshotPid}),
                       'locks',(SELECT coalesce(json_agg(json_build_object('type',locktype,
                         'mode',mode,'granted',granted,'class',classid,'object',objid,'sub',objsubid)), '[]')
                         FROM pg_locks WHERE pid=${snapshotPid} AND (database IS NULL OR
                         database=(SELECT oid FROM pg_database WHERE datname=current_database())))) AS worker,
                    r.import_revision::text AS revision
                  FROM holotes.background_jobs j CROSS JOIN holotes.bank_import_revision r
                  WHERE j.id='${accepted.id}' AND r.singleton
                ) s`,
                barrier.workDeadline,
              ),
            ) as { revision: string; [field: string]: unknown };
            barrier.phase("snapshot_visible", { worker });
            expect(worker).toMatchObject({
              pid: snapshotPid,
              session: { role: "holotes_runtime" },
            });
            const session = (
              worker as {
                session: { state: string; xact_start: string | null };
              }
            ).session;
            // A profile read can borrow this PID after the snapshot commit.
            if (session.state === "idle") {
              expect(session.xact_start).toBeNull();
              expect(worker).toMatchObject({ locks: [] });
            } else
              expect(["active", "idle in transaction"]).toContain(
                session.state,
              );
            expect(snapshot).toEqual({
              status: "running",
              attempts: 1,
              snapshot: true,
              result: null,
              candidates: count,
              classifications: 0,
              history: 0,
              audit: 0,
              locks: 0,
            });
            expect(revision).toMatch(/^\d+$/);
            const {
              result: confirmed,
              requestId,
              durationMs,
            } = await confirmCompeting(
              competingKey,
              barrier.remaining("confirm_http"),
            );
            barrier.phase("confirm_response", { requestId, durationMs });
            competingMs = durationMs;
            competingRequestId = requestId;
            expect(requestId).toMatch(/^[a-f0-9]{32}$/);
            expect(confirmed.id).toMatch(uuid);
            expect(profile.id).toMatch(uuid);
            barrier.remaining("commit_sql");
            const { transaction_id: transactionId, ...committed } = JSON.parse(
              await db(
                `
                SELECT row_to_json(s) FROM (
                  SELECT b.received, b.inserted, t.id::text AS transaction_id,
                    t.source_fields->>'description' AS description,
                    (t.source_fields->>'description' LIKE '%${marker}%') AS matches_broad_rule,
                    t.signed_amount_minor::text AS amount, t.currency_code AS currency,
                    r.result AS receipt,
                    rev.import_revision::text AS revision,
                    j.status, j.attempts,
                    (SELECT count(*) FROM holotes.audit_events
                      WHERE action='bank_import_confirmed' AND bank_batch_id=b.id
                        AND actor_id=r.actor_id AND request_id='${requestId}') AS audit,
                    (SELECT count(*) FROM holotes.classification_job_candidates
                      WHERE job_id=j.id AND transaction_id=t.id) AS candidates
                  FROM holotes.import_batches b
                  JOIN holotes.import_batch_operations link ON link.batch_id=b.id
                  JOIN holotes.bank_transactions t ON t.id=link.transaction_id
                  JOIN holotes.command_receipts r ON r.actor_id='${profile.id}'
                    AND r.operation='confirm_import' AND r.idempotency_key='${competingKey}'
                  CROSS JOIN holotes.bank_import_revision rev
                  CROSS JOIN holotes.background_jobs j
                  WHERE b.id='${confirmed.id}' AND b.preview_id='${competingId}'
                    AND rev.singleton AND j.id='${accepted.id}'
                ) s`,
                barrier.workDeadline,
              ),
            ) as { transaction_id: string; [field: string]: unknown };
            expect(transactionId).toMatch(/^\d+$/);
            competingTransactionId = transactionId;
            expect(committed).toEqual({
              received: 1,
              inserted: 1,
              description: competingDescription,
              matches_broad_rule: true,
              amount: "100",
              currency: "RUB",
              receipt: confirmed,
              revision: String(BigInt(revision) + 1n),
              status: "running",
              attempts: 1,
              audit: 1,
              candidates: 0,
            });
            barrier.phase("commit_visible", { requestId, transactionId });
            await barrier.release();
            overlapConfirmed = true;
          }
          let result:
            | {
                status: string;
                error_code: string | null;
                result: {
                  checked: number;
                  matched: number;
                  unmatched: number;
                  skipped_deleted: number;
                  skipped_changed: number;
                } | null;
              }
            | undefined;
          const pollStart = performance.now();
          let lowerMs = 0;
          const pollingDeadline = Math.min(bodyDeadline, pollStart + 100_000);
          await expect
            .poll(
              async () => {
                const attempt = performance.now();
                let response;
                try {
                  response = await page.request.get(
                    `/api/v1/rules/jobs/${accepted.id}`,
                    {
                      headers: jobAuth,
                      timeout: remaining(pollingDeadline),
                    },
                  );
                } catch (error) {
                  observe("rulesPoll", performance.now() - attempt, undefined, {
                    jobId: accepted.id,
                    parentMs: pollingDeadline - attempt,
                    lost: true,
                    cancellation: "unknown",
                  });
                  console.log(
                    JSON.stringify({
                      kind: "rules_poll",
                      scenario,
                      execution,
                      status: null,
                      latencyMs: performance.now() - attempt,
                      requestId: null,
                      error: "transport",
                    }),
                  );
                  throw error;
                }
                observe("rulesPoll", performance.now() - attempt, response, {
                  jobId: accepted.id,
                  parentMs: pollingDeadline - attempt,
                });
                let payload: unknown;
                try {
                  payload = await response.json();
                } catch {
                  if (response.status() !== 200)
                    pollingErrors.push({
                      status: response.status(),
                      code: null,
                    });
                  throw new Error(
                    `Invalid job response JSON: HTTP ${response.status()}`,
                  );
                } finally {
                  console.log(
                    JSON.stringify({
                      kind: "rules_poll",
                      scenario,
                      execution,
                      status: response.status(),
                      latencyMs: performance.now() - attempt,
                      requestId: response.headers()["x-request-id"] ?? null,
                    }),
                  );
                }
                if (response.status() !== 200) {
                  const code =
                    typeof payload === "object" &&
                    payload !== null &&
                    "code" in payload &&
                    typeof payload.code === "string"
                      ? payload.code
                      : null;
                  pollingErrors.push({ status: response.status(), code });
                  throw new Error(
                    `Job polling failed: HTTP ${response.status()} ${code ?? "invalid_response"}`,
                  );
                }
                if (
                  typeof payload !== "object" ||
                  payload === null ||
                  !("status" in payload) ||
                  !["queued", "running", "succeeded", "failed"].includes(
                    String(payload.status),
                  )
                )
                  throw new Error("Invalid job status response");
                result = payload as typeof result;
                if (result?.status === "running" || result?.status === "queued")
                  lowerMs = performance.now() - pollStart;
                return result?.status;
              },
              { timeout: remaining(pollingDeadline), intervals: [1000] },
            )
            .toMatch(/^(succeeded|failed)$/)
            .catch((error) => {
              observe("terminal", performance.now() - pollStart, undefined, {
                jobId: accepted.id,
                lowerMs,
                state: result?.status,
                lost: true,
                parentMs: bodyDeadline - pollStart,
              });
              return observationFailure(pollingDeadline, result?.status, error);
            });
          const terminalMs = performance.now() - start;
          running = false;
          observe("terminal", performance.now() - pollStart, undefined, {
            jobId: accepted.id,
            lowerMs,
            state: result?.status,
            parentMs: bodyDeadline - pollStart,
          });
          observe("rulesTotal", terminalMs, undefined, {
            jobId: accepted.id,
            state: result?.status,
          });
          await observers.finish([readLoop, sampleLoop], reads, samples);
          if (barrier) await barrier.verifyReleased();
          expect(
            JSON.parse(
              await db(`SELECT json_build_object('actor',actor_id,'session',session_id,
            'key',idempotency_key,'attempts',attempts,'status',status,'result',result,'error',error_code,
            'finished',finished_at IS NOT NULL AND lease_token IS NULL AND lease_until IS NULL)
            FROM holotes.background_jobs WHERE id='${accepted.id}' AND kind='apply_classification_rules'`),
            ),
          ).toEqual({
            actor: profile.id,
            session: profile.current_session_id,
            key: jobKey,
            attempts: 1,
            status: result?.status,
            result: result?.result,
            error: result?.error_code ?? null,
            finished: true,
          });
          const after = await recordScope(`rules-${scenario}-after`);
          expectRub(after.money, scenario === "boundary" ? count : count + 1);
          expect(after.rules_audit).toBe(scenario === "capacity" ? 0 : 1);
          if (scenario === "capacity") expect(after).toEqual(before);
          if (scenario === "boundary") {
            for (const table of [
              "bank_transactions",
              "import_batches",
              "import_batch_operations",
              "bank_import_revision",
              "e2e_file_fingerprints",
            ])
              expect(after[table]).toEqual(before[table]);
          }
          expect(
            await db(
              "SELECT count(*) FROM holotes.bank_transactions WHERE signed_amount_minor IS DISTINCT FROM 100",
            ),
          ).toBe("0");
          const state = JSON.parse(
            await db(
              `SELECT row_to_json(x) FROM (SELECT snapshot_at IS NOT NULL AS snapshot, (SELECT count(*) FROM holotes.classification_job_candidates WHERE job_id='${accepted.id}') AS candidates, (SELECT count(*) FROM holotes.classification_job_candidates j JOIN holotes.bank_transactions t ON t.id=j.transaction_id WHERE j.job_id='${accepted.id}' AND t.source_fields->>'description'='${competingDescription}') AS competing_candidates, (SELECT count(*) FROM holotes.classifications WHERE applied_rule_id IN (${ids.join(",")})) AS classifications, (SELECT count(*) FROM holotes.classification_rule_applications WHERE rule_id IN (${ids.join(",")})) AS history, (SELECT count(DISTINCT transaction_id) FROM holotes.classification_rule_applications WHERE rule_id IN (${ids.join(",")})) AS unique_history FROM holotes.background_jobs WHERE id='${accepted.id}') x`,
            ),
          ) as {
            snapshot: boolean;
            candidates: number;
            competing_candidates: number;
            classifications: number;
            history: number;
            unique_history: number;
          };
          if (scenario === "capacity") {
            expect(result?.status).toBe("failed");
            expect(result?.error_code).toBe("capacity");
            expect(result?.result).toBeNull();
            expect(state).toEqual({
              snapshot: false,
              candidates: 0,
              competing_candidates: 0,
              classifications: 0,
              history: 0,
              unique_history: 0,
            });
          } else {
            expect(result?.status).toBe("succeeded");
            expect(result?.result).toEqual({
              checked: count,
              matched: count,
              unmatched: 0,
              skipped_deleted: 0,
              skipped_changed: 0,
            });
            expect(state).toEqual({
              snapshot: true,
              candidates: count,
              competing_candidates: 0,
              classifications: count,
              history: count,
              unique_history: count,
            });
            const distribution = JSON.parse(
              await db(
                "SELECT coalesce(json_agg(row_to_json(x)),'[]') FROM (SELECT applied_rule_id::text AS id,count(*)::text AS count FROM holotes.classifications WHERE source='rule' GROUP BY applied_rule_id ORDER BY applied_rule_id) x",
              ),
            ) as { id: string; count: string }[];
            expect(distribution).toEqual([
              { id: ids[0], count: "1" },
              { id: ids[1], count: String(count - 1) },
            ]);
            const historyDistribution = JSON.parse(
              await db(
                `SELECT coalesce(json_agg(row_to_json(x)),'[]') FROM (SELECT rule_id::text AS id,count(*)::text AS count FROM holotes.classification_rule_applications WHERE rule_id IN (${ids.join(",")}) GROUP BY rule_id ORDER BY rule_id) x`,
              ),
            ) as { id: string; count: string }[];
            expect(historyDistribution).toEqual(distribution);
            expect(after.classifications?.rows).toBe(String(count));
            expect(after.classification_rule_applications?.rows).toBe(
              String(count),
            );
            expect(
              await db(`SELECT count(*) FROM holotes.classification_rule_applications h
              JOIN holotes.classifications c ON c.transaction_id=h.transaction_id
              JOIN holotes.classification_job_candidates k ON k.transaction_id=h.transaction_id
              WHERE k.job_id='${accepted.id}' AND h.actor_id='${profile.id}'
                AND h.rule_version=c.applied_rule_version AND h.rule_id=c.applied_rule_id`),
            ).toBe(String(count));
          }
          if (barrier) {
            expect(
              await db(
                `SELECT count(*) FROM holotes.bank_transactions t
                 WHERE t.id='${competingTransactionId}' AND t.source_fields->>'description'='${competingDescription}'
                   AND NOT EXISTS (SELECT 1 FROM holotes.classification_job_candidates
                     WHERE job_id='${accepted.id}' AND transaction_id=t.id)
                   AND NOT EXISTS (SELECT 1 FROM holotes.classifications WHERE transaction_id=t.id)
                   AND NOT EXISTS (SELECT 1 FROM holotes.classification_rule_applications WHERE transaction_id=t.id)`,
              ),
            ).toBe("1");
            expect(
              await db(
                "SELECT count(*),sum(signed_amount_minor) FROM holotes.bank_transactions",
              ),
            ).toBe(`${count + 1}|${(BigInt(count) + 1n) * 100n}`);
            expect(id).toMatch(uuid);
            expect(
              await db(`SELECT t.currency_code, count(*), sum(t.signed_amount_minor)
                FROM holotes.import_batches b
                JOIN holotes.import_batch_operations link ON link.batch_id=b.id
                JOIN holotes.bank_transactions t ON t.id=link.transaction_id
                WHERE b.preview_id IN ('${id}', '${competingId}')
                GROUP BY b.id, b.preview_id, t.currency_code
                ORDER BY b.preview_id='${competingId}'`),
              "Each import batch must reconcile in RUB",
            ).toBe("RUB|100000|10000000\nRUB|1|100");
          }
          if (scenario !== "capacity") {
            expect(id).toMatch(uuid);
            expect(
              await db(`SELECT count(*)
                FROM holotes.import_batches b
                JOIN holotes.import_batch_operations link ON link.batch_id=b.id
                JOIN holotes.bank_transactions t ON t.id=link.transaction_id
                LEFT JOIN holotes.classifications c ON c.transaction_id=t.id
                WHERE b.preview_id='${id}' AND (
                  c.pnl_include IS DISTINCT FROM false
                  OR c.cf_include IS DISTINCT FROM false
                  OR c.pnl_category_id IS NOT NULL
                  OR c.cf_category_id IS NOT NULL
                  OR c.status IS DISTINCT FROM 'classified'
                  OR c.source IS DISTINCT FROM 'rule'
                  OR c.applied_rule_id IS DISTINCT FROM CASE
                    WHEN t.source_fields->>'description'='${marker}-0' THEN ${ids[0]}::bigint
                    ELSE ${ids[1]}::bigint END
                  OR c.applied_rule_version IS DISTINCT FROM 1
                  OR c.version IS DISTINCT FROM 1
                  OR c.comment IS DISTINCT FROM ''
                )`),
              "Every original operation must have the expected rule classification",
            ).toBe("0");
            // Worker audit has no job ID. Correlate by actor and the execution
            // window of the only rule job in this isolated scenario.
            expect(
              await db(`SELECT count(a.id), count(a.id) FILTER (
                  WHERE a.occurred_at BETWEEN j.snapshot_at AND j.finished_at)
                FROM holotes.background_jobs j
                JOIN holotes.audit_events a ON a.actor_id=j.actor_id
                  AND a.action='rules_applied'
                WHERE j.id='${accepted.id}' AND j.actor_id='${profile.id}'
                  AND j.kind='apply_classification_rules' AND j.status='succeeded'`),
              "The successful job must produce exactly one rules_applied audit event for its actor",
            ).toBe("1|1");
          }
          console.log(
            JSON.stringify({
              kind: "rules_benchmark",
              scenario,
              execution,
              enqueueMs,
              terminalMs,
              competingMs,
              competingRequestId,
              overlapConfirmed,
              reads: reads.length,
              readMaxMs: reads.length ? Math.max(...reads) : null,
              samples,
              sqlBefore,
              sqlAfter: await sqlMetrics(),
              state,
            }),
          );
          expect(reads.length).toBeGreaterThan(0);
          expect(samples.length).toBeGreaterThan(0);
          expect(
            pollingErrors,
            "Polling availability failures must remain visible even after terminal success",
          ).toEqual([]);
        } catch (error) {
          primaryError = error;
          throw error;
        } finally {
          running = false;
          const diagnostics: unknown[] = [];
          try {
            await barrier?.cancel();
          } catch (error) {
            diagnostics.push(String(error));
          }
          const collectors = await observers.finish(
            [readLoop, sampleLoop],
            reads,
            samples,
          );
          for (const collector of collectors)
            if (collector.status === "rejected")
              diagnostics.push(String(collector.reason));
          console.log(
            JSON.stringify({
              kind: "rules_benchmark_samples",
              scenario,
              execution,
              pollingErrors,
              reads,
              samples,
              sqlBefore,
              competingMs,
              competingRequestId,
              overlapConfirmed,
            }),
          );
          try {
            const diagnosticsDeadline = performance.now() + 10_000;
            const safe = !barrier || barrier.diagnosticsSafe;
            if (!safe)
              diagnostics.push(
                "Final database diagnostics skipped because server stop was not confirmed",
              );
            const persisted =
              acceptedId === null || !safe
                ? null
                : await db(
                    `SELECT row_to_json(x) FROM (SELECT status, attempts, error_code, result, created_at, started_at, snapshot_at, finished_at, extract(epoch FROM started_at-created_at)*1000 AS queue_ms, extract(epoch FROM snapshot_at-started_at)*1000 AS start_to_snapshot_marker_ms, extract(epoch FROM finished_at-snapshot_at)*1000 AS snapshot_marker_to_finish_ms, (SELECT count(*) FROM holotes.classification_job_candidates WHERE job_id='${acceptedId}') AS candidates, (SELECT count(*) FROM holotes.classifications WHERE applied_rule_id IN (${ids.join(",")})) AS classifications, (SELECT count(*) FROM holotes.classification_rule_applications WHERE rule_id IN (${ids.join(",")})) AS history, (SELECT count(DISTINCT transaction_id) FROM holotes.classification_rule_applications WHERE rule_id IN (${ids.join(",")})) AS unique_history FROM holotes.background_jobs WHERE id='${acceptedId}') x`,
                    diagnosticsDeadline,
                  );
            console.log(
              JSON.stringify({
                kind: "rules_benchmark_diagnostics",
                scenario,
                execution,
                pollingErrors,
                reads,
                samples,
                sqlBefore,
                sqlAfter: safe
                  ? JSON.parse(await db(sqlMetricsQuery, diagnosticsDeadline))
                  : null,
                persisted: persisted ? JSON.parse(persisted) : null,
              }),
            );
          } catch (error) {
            diagnostics.push(String(error));
          }
          if (diagnostics.length) {
            console.error(
              JSON.stringify({
                kind: "rules_benchmark_diagnostic_errors",
                scenario,
                execution,
                errors: diagnostics,
              }),
            );
            if (primaryError === undefined)
              throw new Error(
                `Benchmark diagnostics failed: ${diagnostics.join("; ")}`,
              );
          }
        }
        for (const ruleId of ids)
          expect(
            (
              await page.request.delete(`/api/v1/rules/${ruleId}?version=1`, {
                headers: { ...auth, "idempotency-key": crypto.randomUUID() },
              })
            ).status(),
          ).toBe(200);
        expect(await clearBankJob(page, auth, bodyDeadline)).toEqual({
          batches: scenario === "boundary" ? 1 : 2,
          transactions:
            scenario === "capacity" || scenario === "concurrent"
              ? 100_001
              : 100_000,
        });
      }
    } finally {
      await context.close();
    }
  });
}

for (const scenario of [
  "unclassified",
  "classified",
  "after-capacity",
] as const) {
  test(`release clear measurements: ${scenario} @case-clear-${scenario} @phase-clear`, async ({
    page,
  }) => {
    test.skip(
      process.env.HOLOTES_CLEAR_BENCH !== "1",
      "Opt-in clear performance run",
    );
    test.setTimeout(480_000);
    const bodyDeadline = performance.now() + test.info().timeout;
    const database = scenarioDatabase();
    await login(page, "e2e-admin");
    const origin = new URL(page.url()).origin;
    const profile = (await workloadJson(page, "/api/v1/profile")) as {
      id: string;
      current_session_id: string;
    };
    const csrf = (await workloadJson(page, "/api/v1/auth/csrf")) as {
      csrf_token: string;
    };
    const headers = {
      origin,
      "x-csrf-token": csrf.csrf_token,
      "x-expected-user-id": profile.id,
      "x-expected-session-id": profile.current_session_id,
    };
    const sql = async (query: string) => executeScenarioSql(database, query);
    const header =
      "Номер счёта;Дебет/Кредит;Дата проведения;Сумма в валюте счёта;Валюта счёта;Описание операции\n";
    let running = true;
    let primaryError: unknown;
    const clearKey = crypto.randomUUID();
    let jobId: string | undefined;
    const requests: { status: number; ms: number; requestId?: string }[] = [];
    const observers = observationWindow();
    const profiles: number[] = [];
    const samples: {
      atMs: number;
      database: string;
      process: string[];
      observerMs: number;
    }[] = [];
    let collector: Promise<void> | undefined;
    let sampler: Promise<void> | undefined;
    try {
      const upload = async (rows: string) => {
        const preview = await page.request.post("/api/v1/imports/previews", {
          headers: {
            ...headers,
            "x-filename": "clear-load.csv",
            "content-type": "application/octet-stream",
          },
          data: Buffer.from(header + rows),
          timeout: 100_000,
        });
        expect(preview.status()).toBe(201);
        const { id } = (await preview.json()) as { id: string };
        const accepted = await page.request.post(
          `/api/v1/imports/previews/${id}/confirm`,
          {
            headers: { ...headers, "idempotency-key": crypto.randomUUID() },
            timeout: 100_000,
          },
        );
        expect(accepted.status()).toBe(200);
        return (await accepted.json()) as { inserted: number };
      };
      const rows = Array.from(
        { length: 100_000 },
        (_, i) => `1;Кредит;01.08.2024;1;643;clear-load-${i}\n`,
      ).join("");
      expect((await upload(rows)).inserted).toBe(100_000);
      if (scenario === "after-capacity")
        expect(
          (await upload("2;Кредит;02.08.2024;1;643;clear-overflow\n")).inserted,
        ).toBe(1);
      if (scenario === "classified")
        expect(
          (await upload("1;Кредит;01.08.2024;1;643;clear-load-0\n")).inserted,
        ).toBe(0);
      if (scenario === "classified") {
        await sql(
          "INSERT INTO holotes.classifications(transaction_id,source,pnl_include,cf_include) SELECT id,'manual',true,true FROM holotes.bank_transactions WHERE source_fields->>'description'<>'clear-load-0'",
        );
        const created = await page.request.post("/api/v1/rules", {
          headers: { ...headers, "idempotency-key": crypto.randomUUID() },
          data: {
            name: "clear-history",
            priority: 10,
            is_active: true,
            direction_filter: "any",
            match_field: "description",
            match_type: "equals",
            match_value: "clear-load-0",
            amount_operator: "any",
            amount_value_minor: null,
            amount_value_to_minor: null,
            pnl_include: false,
            pnl_category_id: null,
            cf_include: false,
            cf_category_id: null,
          },
        });
        expect(created.status()).toBe(201);
        const applied = await page.request.post("/api/v1/rules/apply", {
          headers: { ...headers, "idempotency-key": crypto.randomUUID() },
          data: {},
        });
        expect(applied.status()).toBe(202);
        const job = (await applied.json()).id;
        expect(job).toMatch(/^[a-f0-9-]{36}$/);
        const applyDeadline = Math.min(
          bodyDeadline,
          performance.now() + 100_000,
        );
        await expectCommittedJob(database, job, applyDeadline);
        expect(
          await sql(`SELECT count(*) FROM holotes.classification_rule_applications h
          JOIN holotes.bank_transactions t ON t.id=h.transaction_id
          WHERE t.source_fields->>'description'='clear-load-0' AND h.actor_id='${profile.id}'
            AND h.rule_version=1`),
        ).toBe("1");
      }
      const expectedCount = scenario === "after-capacity" ? 100_001 : 100_000;
      expect(await sql("SELECT count(*) FROM holotes.bank_transactions")).toBe(
        String(expectedCount),
      );
      expect(
        await sql(
          "SELECT coalesce(sum(signed_amount_minor),0) FROM holotes.bank_transactions",
        ),
      ).toBe(String(BigInt(expectedCount) * 100n));
      const before = await recordScope(`clear-${scenario}-before`);
      expectRub(before.money, expectedCount);
      expect(before.audit_events?.rows).toBe(
        scenario === "unclassified" ? "1" : "2",
      );
      expect(before.import_batches?.rows).toBe(before.audit_events?.rows);
      expect(
        await sql(
          `SELECT count(DISTINCT transaction_id) FROM holotes.import_batch_operations`,
        ),
      ).toBe(String(expectedCount));
      expect(before.import_batch_operations?.rows).toBe(
        scenario === "unclassified" ? "100000" : "100001",
      );
      expect(
        await sql(
          "SELECT count(*) FROM holotes.bank_transactions WHERE signed_amount_minor IS DISTINCT FROM 100",
        ),
      ).toBe("0");
      const retained = await sql(
        "SELECT row_to_json(s) FROM (SELECT (SELECT count(*) FROM holotes.original_files) AS originals,(SELECT count(*) FROM holotes.import_previews) AS previews,(SELECT count(*) FROM holotes.classification_rule_applications) AS history,(SELECT count(*) FROM holotes.classification_rules) AS rules,(SELECT count(*) FROM holotes.categories) AS categories) s",
      );
      if (scenario === "classified") {
        expect(await sql("SELECT count(*) FROM holotes.classifications")).toBe(
          "100000",
        );
        expect(
          await sql(
            "SELECT max(n) FROM (SELECT count(*) n FROM holotes.import_batch_operations GROUP BY transaction_id) x",
          ),
        ).toBe("2");
      }
      if (scenario === "after-capacity") {
        const rule = await page.request.post("/api/v1/rules/apply", {
          headers: { ...headers, "idempotency-key": crypto.randomUUID() },
          data: {},
        });
        expect(rule.status()).toBe(202);
        const { id } = (await rule.json()) as { id: string };
        if (!/^[a-f0-9-]{36}$/.test(id))
          throw new Error("Invalid capacity job ID");
        let terminal: { status: string; error_code: string | null } | undefined;
        const capacityDeadline = Math.min(
          bodyDeadline,
          performance.now() + 100_000,
        );
        await expect
          .poll(
            async () => {
              const response = await page.request.get(
                `/api/v1/rules/jobs/${id}`,
                { headers, timeout: pollRequest(capacityDeadline) },
              );
              expect(response.status()).toBe(200);
              terminal = await response.json();
              return terminal?.status;
            },
            { timeout: remaining(capacityDeadline) },
          )
          .toBe("failed")
          .catch((error) =>
            observationFailure(capacityDeadline, terminal?.status, error),
          );
        expect(terminal?.error_code).toBe("capacity");
        const capacityState = await sql(`SELECT row_to_json(s) FROM (
          SELECT j.id,j.status,j.attempts,j.snapshot_at,j.result,j.error_code,
          (SELECT count(*) FROM holotes.classification_job_candidates WHERE job_id=j.id) candidates
          FROM holotes.background_jobs j WHERE j.id='${id}') s`);
        expect(JSON.parse(capacityState)).toEqual({
          id,
          status: "failed",
          attempts: 1,
          snapshot_at: null,
          result: null,
          error_code: "capacity",
          candidates: 0,
        });
        expect(await sql("SELECT count(*) FROM holotes.classifications")).toBe(
          "0",
        );
      }
      if (scenario === "after-capacity")
        expect(await recordScope("clear-after-capacity-before-clear")).toEqual(
          before,
        );
      collector = (async () => {
        while (running) {
          const start = performance.now();
          const response = await page.request.get("/api/v1/profile", {
            timeout: observers.timeout(),
          });
          if (response.status() !== 200)
            throw new Error(
              JSON.stringify({
                request: "GET /api/v1/profile",
                status: response.status(),
                requestId: response.headers()["x-request-id"] ?? null,
                durationMs: performance.now() - start,
              }),
            );
          profiles.push(performance.now() - start);
          await pause(25);
        }
      })();
      void collector.catch(() => {});
      const sampleStarted = performance.now();
      sampler = (async () => {
        while (running) {
          const processCommand = disposableCommand([
            "exec",
            "-T",
            "server",
            "sh",
            "-c",
            "cat /proc/1/status; cat /proc/1/stat",
          ]);
          const sampling = performance.now();
          const ms = observers.timeout();
          const [processResult, dbResult] = await Promise.allSettled([
            workerCommand(processCommand, ms),
            executeScenarioSql(
              database,
              "SELECT row_to_json(s) FROM (SELECT count(*) FILTER (WHERE state='active') AS active,count(*) FILTER (WHERE wait_event_type='Lock') AS lock_waiters,count(*) AS connections FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()) s",
              sampling + ms,
            ),
          ]);
          if (processResult.status === "rejected") throw processResult.reason;
          if (dbResult.status === "rejected") throw dbResult.reason;
          const processSample = processResult.value,
            dbSample = dbResult.value;
          if (
            !/^VmRSS:\s+\d+ kB$/m.test(processSample.stdout) ||
            !/^VmHWM:\s+\d+ kB$/m.test(processSample.stdout)
          )
            throw new Error("Invalid clear memory sample");
          samples.push({
            observerMs: performance.now() - sampling,
            atMs: performance.now() - sampleStarted,
            database: dbSample,
            process: processSample.stdout
              .split("\n")
              .filter((line) => /^(VmRSS|VmHWM):|^1 \(/.test(line)),
          });
          await pause(sampleIntervalMs);
        }
      })();
      void sampler.catch(() => {});
      const scope = await page.request.get("/api/v1/transactions/clear-scope", {
        headers,
      });
      expect(scope.status()).toBe(200);
      const { import_revision } = (await scope.json()) as {
        import_revision: string;
      };
      const start = performance.now();
      const response = await page.request.delete("/api/v1/transactions/all", {
        headers: { ...headers, "idempotency-key": clearKey },
        data: { import_revision },
      });
      requests.push({
        status: response.status(),
        ms: performance.now() - start,
        requestId: response.headers()["x-request-id"],
      });
      observe("clearEnqueue", requests[0]!.ms, response);
      expect(response.status()).toBe(202);
      const acceptedId = ((await response.json()) as { id: string }).id;
      expect(acceptedId).toMatch(
        /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i,
      );
      jobId = acceptedId;
      let terminal:
        | {
            status: string;
            result: { batches: number; transactions: number } | null;
          }
        | undefined;
      const pollStart = performance.now();
      let lowerMs = 0;
      const clearDeadline = Math.min(bodyDeadline, pollStart + 100_000);
      await expect
        .poll(
          async () => {
            const startPoll = performance.now();
            const status = await page.request.get(
              `/api/v1/transactions/clear-jobs/${jobId}`,
              { headers, timeout: pollRequest(clearDeadline) },
            );
            requests.push({
              status: status.status(),
              ms: performance.now() - startPoll,
              requestId: status.headers()["x-request-id"],
            });
            observe("clearPoll", requests.at(-1)!.ms, status, {
              jobId: acceptedId,
              parentMs: clearDeadline - startPoll,
            });
            expect(status.status()).toBe(200);
            terminal = await status.json();
            if (terminal?.status === "running" || terminal?.status === "queued")
              lowerMs = performance.now() - pollStart;
            return terminal?.status;
          },
          { timeout: remaining(clearDeadline), intervals: [100, 250, 500] },
        )
        .toMatch(/^(failed|succeeded)$/)
        .catch((error) => {
          observe("terminal", performance.now() - pollStart, undefined, {
            jobId: acceptedId,
            lowerMs,
            state: terminal?.status,
            lost: true,
            parentMs: bodyDeadline - pollStart,
          });
          return observationFailure(clearDeadline, terminal?.status, error);
        });
      running = false;
      observe("terminal", performance.now() - pollStart, undefined, {
        jobId: acceptedId,
        lowerMs,
        state: terminal?.status,
        parentMs: bodyDeadline - pollStart,
      });
      observe("clearTotal", performance.now() - start, undefined, {
        jobId: acceptedId,
        state: terminal?.status,
      });
      await observers.finish([collector, sampler], profiles, samples);
      const after = await recordScope(`clear-${scenario}-after`);
      expectRub(after.money, 0);
      for (const table of [
        "bank_transactions",
        "import_batches",
        "import_batch_operations",
        "classifications",
      ])
        expect(after[table]?.rows).toBe("0");
      for (const table of [
        "e2e_file_fingerprints",
        "classification_rule_applications",
        "classification_rules",
        "categories",
        "command_receipts",
        "audit_events",
      ])
        expect(after[table]).toEqual(before[table]);
      expect(terminal?.status).toBe("succeeded");
      expect(terminal?.result).toEqual({
        batches: scenario === "unclassified" ? 1 : 2,
        transactions: expectedCount,
      });
      const requestId = response.headers()["x-request-id"];
      expect(requestId).toMatch(/^[a-f0-9]{32}$/);
      const replay = await page.request.delete("/api/v1/transactions/all", {
        headers: { ...headers, "idempotency-key": clearKey },
        data: { import_revision },
      });
      expect(replay.status()).toBe(202);
      expect(await replay.json()).toEqual({ id: acceptedId });
      expect(replay.headers()["x-request-id"]).toMatch(/^[a-f0-9]{32}$/);
      expect(replay.headers()["x-request-id"]).not.toBe(requestId);
      const evidence = await sql(`SELECT json_build_object(
        'jobs',(SELECT json_agg(json_build_object('id',id,'actor',actor_id,'session',session_id,
          'request',request_id,'revision',parameters->>'import_revision','status',status,
          'attempts',attempts,'result',result,'lease',lease_token,'error',error_code))
          FROM holotes.background_jobs WHERE kind='clear_bank' AND idempotency_key='${clearKey}'),
        'receipts',(SELECT json_agg(json_build_object('actor',actor_id,'result',result,'key',idempotency_key))
          FROM holotes.command_receipts WHERE operation='clear_bank'),
        'audits',(SELECT json_agg(json_build_object('actor',actor_id,'request',request_id))
          FROM holotes.audit_events WHERE action='bank_cleared'))`);
      expect(JSON.parse(evidence)).toEqual({
        jobs: [
          {
            id: acceptedId,
            actor: profile.id,
            session: profile.current_session_id,
            request: requestId,
            revision: import_revision,
            status: "succeeded",
            attempts: 1,
            result: terminal?.result,
            lease: null,
            error: null,
          },
        ],
        receipts: [
          { actor: profile.id, result: terminal?.result, key: clearKey },
        ],
        audits: [{ actor: profile.id, request: requestId }],
      });
      expect(await sql("SELECT count(*) FROM holotes.bank_transactions")).toBe(
        "0",
      );
      expect(await sql("SELECT count(*) FROM holotes.classifications")).toBe(
        "0",
      );
      expect(
        await sql(
          "SELECT row_to_json(s) FROM (SELECT (SELECT count(*) FROM holotes.original_files) AS originals,(SELECT count(*) FROM holotes.import_previews) AS previews,(SELECT count(*) FROM holotes.classification_rule_applications) AS history,(SELECT count(*) FROM holotes.classification_rules) AS rules,(SELECT count(*) FROM holotes.categories) AS categories) s",
        ),
      ).toBe(retained);
      expect(
        requests.every((request) => request.ms < 5_000),
        eventFile ? "x1-clear-request-budget" : undefined,
      ).toBe(true);
      expect(requests.slice(1).every((request) => request.status === 200)).toBe(
        true,
      );
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      running = false;
      const settled = await observers.finish(
        [...(collector ? [collector] : []), ...(sampler ? [sampler] : [])],
        profiles,
        samples,
      );
      const errors = settled.filter((item) => item.status === "rejected");
      try {
        const state = await sql(
          "SELECT row_to_json(s) FROM (SELECT (SELECT count(*) FROM holotes.bank_transactions) AS transactions,(SELECT count(*) FROM holotes.import_batches) AS batches,(SELECT count(*) FROM holotes.classifications) AS classifications,(SELECT count(*) FROM holotes.command_receipts WHERE operation='clear_bank') AS receipts,(SELECT count(*) FROM holotes.audit_events WHERE action='bank_cleared') AS audits,(SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock') AS lock_waiters) s",
        );
        const memory = (
          await disposableDocker(
            "exec",
            "-T",
            "server",
            "sh",
            "-c",
            "cat /proc/1/status; cat /proc/1/stat",
          )
        )
          .split("\n")
          .filter((line) => /^(VmRSS|VmHWM):|^1 \(/.test(line));
        const job = jobId
          ? await sql(
              `SELECT row_to_json(j) FROM (SELECT id,kind,status,attempts,created_at,started_at,finished_at,error_code,
                actor_id,request_id,idempotency_key,parameters,result,
                (SELECT count(*) FROM holotes.import_batch_operations) AS links,
                (SELECT json_agg(json_build_object('actor',r.actor_id,'result',r.result)) FROM holotes.command_receipts r
                  WHERE r.operation='clear_bank' AND r.idempotency_key='${clearKey}') AS receipts,
                (SELECT json_agg(json_build_object('actor',a.actor_id,'request',a.request_id))
                  FROM holotes.audit_events a WHERE a.action='bank_cleared') AS audits
                FROM holotes.background_jobs WHERE id='${jobId}') j`,
            )
          : null;
        console.log(
          JSON.stringify({
            kind: "clear_benchmark_diagnostics",
            clearKey,
            actor: profile.id,
            scenario,
            job,
            state,
            requests,
            profiles,
            samples,
            memory,
            collectorErrors: errors.map((item) =>
              item.status === "rejected" ? String(item.reason) : "unknown",
            ),
          }),
        );
        if (errors.length && primaryError === undefined)
          throw new Error("Clear observation failed");
      } catch (error) {
        console.error("clear diagnostics failed", error);
        if (primaryError === undefined) throw error;
      }
    }
  });
}

async function parallelConfirmations(
  admin: Page,
  editor: Page,
  auth: { "x-csrf-token": string; origin: string },
  bodyDeadline: number,
) {
  const observer = "bank-e2e-bench-observer";
  const firstActor = (await workloadJson(admin, "/api/v1/profile")).id;
  const secondActor = (await workloadJson(editor, "/api/v1/profile")).id;
  expect(firstActor).not.toBe(secondActor);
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
    "x-csrf-token": (await workloadJson(editor, "/api/v1/auth/csrf"))
      .csrf_token as string,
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
  const database = scenarioDatabase();
  const sql = (statement: string) => executeScenarioSql(database, statement);
  const batchCount = async () =>
    Number(await sql("SELECT count(*) FROM holotes.import_batches"));
  const firstKey = crypto.randomUUID();
  const secondKey = crypto.randomUUID();
  const receipts = () =>
    sql(
      "SELECT count(*) FROM holotes.command_receipts WHERE operation='confirm_import'",
    );
  const receiptsBefore = await receipts();
  const importHistory = () =>
    sql(`SELECT import_revision,
      (SELECT count(*) FROM holotes.audit_events WHERE action='bank_import_confirmed'),
      (SELECT count(*) FROM holotes.import_batch_operations)
      FROM holotes.bank_import_revision WHERE singleton`);
  const historyBefore = await importHistory();
  const held = sql(
    "SELECT pg_advisory_lock(725619047114); SELECT pg_sleep(12)",
  );
  void held.catch(() => {});
  try {
    const lockDeadline = Math.min(bodyDeadline, performance.now() + 5000);
    await expect
      .poll(
        () =>
          executeScenarioSql(
            database,
            "SELECT pg_try_advisory_lock(725619047114)",
            lockDeadline,
          ),
        { timeout: remaining(lockDeadline) },
      )
      .toBe("f");
    const thirdKey = crypto.randomUUID();
    const refused = await Promise.all([
      confirm(admin, auth, one, firstKey),
      confirm(editor, editorAuth, two, secondKey),
      confirm(admin, auth, one, thirdKey),
    ]);
    await Promise.all([
      importObservation(refused[0], one, firstKey, "injected-lock"),
      importObservation(refused[1], two, secondKey, "injected-lock"),
      importObservation(refused[2], one, thirdKey, "injected-lock"),
    ]);
    expect(refused.map((response) => response.status()).sort()).toEqual([
      429, 503, 503,
    ]);
    for (const response of refused) {
      const requestId = response.headers()["x-request-id"];
      expect(await response.json()).toEqual({
        code: response.status() === 503 ? "bank_busy" : "bank_capacity",
      });
      const diagnostic = await logFor(requestId);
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
    expect(await batchCount()).toBe(0);
    expect(await receipts()).toBe(receiptsBefore);
    expect(await importHistory()).toBe(historyBefore);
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
    const reads: {
      endpoint: string;
      status: number;
      durationMs: number;
      requestId: string | null;
    }[] = [];
    while (active) {
      const readOperations = reads.length % 2 === 0;
      const endpoint = readOperations
        ? "/api/v1/transactions?size=25"
        : "/api/v1/profile";
      const readStarted = performance.now();
      const response = await readPage.request.get(endpoint);
      const rawRequestId = response.headers()["x-request-id"];
      reads.push({
        endpoint,
        status: response.status(),
        durationMs: performance.now() - readStarted,
        requestId:
          rawRequestId && /^[a-f0-9]{32}$/.test(rawRequestId)
            ? rawRequestId
            : null,
      });
      if (readOperations && response.ok()) {
        expect([0, 100_000, 150_000]).toContain((await response.json()).total);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(reads.length).toBeGreaterThan(0);
    const failedReads = reads.filter((read) => read.status !== 200);
    if (failedReads.length > 0)
      console.log(
        JSON.stringify({
          kind: "concurrent_read_poll_failure",
          readCount: reads.length,
          failedReads,
        }),
      );
    expect(reads.every((read) => read.status === 200)).toBe(true);
    const responses = await all;
    const unexpected = await Promise.all([
      importObservation(responses[0], one, firstKey, "parallel", firstActor),
      importObservation(responses[1], two, secondKey, "parallel", secondActor),
    ]);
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
          diagnostic: await logFor(requestId),
        }),
      );
    }
    const historyAfterPair = await importHistory();
    const [replayFirst, replaySecond] = await Promise.all([
      confirm(admin, auth, one, firstKey),
      confirm(editor, editorAuth, two, secondKey),
    ]);
    await importObservation(
      replayFirst,
      one,
      firstKey,
      "replay",
      firstActor,
      responses[0].ok() ? responses[0].headers()["x-request-id"] : undefined,
    );
    await importObservation(
      replaySecond,
      two,
      secondKey,
      "replay",
      secondActor,
      responses[1].ok() ? responses[1].headers()["x-request-id"] : undefined,
    );
    if (responses[0].ok())
      expect(await replayFirst.json()).toEqual(await responses[0].json());
    if (responses[1].ok())
      expect(await replaySecond.json()).toEqual(await responses[1].json());
    expect(replayFirst.status()).toBe(200);
    expect(replaySecond.status()).toBe(200);
    const inserted = await Promise.all(
      [replayFirst, replaySecond].map(
        async (response) => (await response.json()).inserted as number,
      ),
    );
    expect(inserted.sort((a, b) => a - b)).toEqual([50_000, 100_000]);
    expect(await aggregate()).toBe(150_000);
    expect(
      await sql(`SELECT count(*),sum(signed_amount_minor),
      count(*) FILTER(WHERE currency_code<>'RUB' OR signed_amount_minor<>100),
      (SELECT count(*) FROM holotes.import_batch_operations)
      FROM holotes.bank_transactions`),
    ).toBe("150000|15000000|0|200000");
    expect(await batchCount()).toBe(2);
    expect(Number(await receipts()) - Number(receiptsBefore)).toBe(2);
    const [revision, audits] = historyBefore.split("|").map(BigInt);
    if (revision === undefined || audits === undefined)
      throw new Error("Missing import history baseline");
    const historyAfterReplay = await importHistory();
    expect(historyAfterReplay).toBe(`${revision + 2n}|${audits + 2n}|200000`);
    console.log(
      JSON.stringify({
        kind: "parallel_reconciled",
        total: 150_000,
        newRows: inserted,
        reads: reads.length,
        peak: (
          await disposableDocker(
            "exec",
            "-T",
            "server",
            "grep",
            "^VmHWM:",
            "/proc/1/status",
          )
        ).trim(),
      }),
    );
    await logout(readPage);
    if (unexpected.some(Boolean))
      throw new Error(
        "Unexpected parallel import availability failure despite recovery",
      );
    expect(responses.map((response) => response.status())).toEqual([200, 200]);
    expect(historyAfterPair).toBe(historyAfterReplay);
  } finally {
    await reader.close();
  }
}
