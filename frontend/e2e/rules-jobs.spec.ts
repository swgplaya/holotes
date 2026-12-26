// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { randomUUID } from "node:crypto";
import { type Page, type Request } from "@playwright/test";
import {
  captureCi9Observation,
  expect,
  markCi9Observation,
  markCi9Profile,
  test as isolatedTest,
} from "./scenario";

const password = process.env.HOLOTES_E2E_PASSWORD;
if (!password) throw new Error("Missing ephemeral fixture password");
const acceptedId = "11111111-1111-4111-8111-111111111111";
const applyPath = "**/api/v1/rules/apply";
const jobsPath = "**/api/v1/rules/jobs/*";
const test = isolatedTest.extend<{
  rulesState: { administrator: Page; scenarioUser: string; deadline: number };
}>({
  rulesState: async ({ browser }, use) => {
    const deadline = performance.now() + test.info().timeout;
    const context = await browser.newContext({
      baseURL: process.env.HOLOTES_E2E_URL,
      ignoreHTTPSErrors: true,
    });
    try {
      const administrator = await context.newPage();
      await login(administrator, "e2e-admin");
      const scenarioUser = `rules-${randomUUID().slice(0, 12)}`;
      await fixtureUser(administrator, scenarioUser);
      await use({ administrator, scenarioUser, deadline });
    } finally {
      await context.close();
    }
  },
});

async function login(page: Page, user: string) {
  await page.goto("/");
  await page.getByLabel("Логин", { exact: true }).fill(user);
  await page.getByLabel("Пароль", { exact: true }).fill(password!);
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(page.getByRole("navigation")).toBeVisible();
}
async function rules(page: Page) {
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Правила" })
    .click();
  await expect(
    page.getByRole("button", {
      name: /Применить правила|Повторить постановку/,
    }),
  ).toBeVisible();
}
function apply(page: Page) {
  return page.getByRole("button", {
    name: /Применить правила|Повторить постановку/,
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function current(page: Page, timeout?: number) {
  const response = await page.request.get("/api/v1/profile", { timeout });
  expect(response.status()).toBe(200);
  return (await response.json()) as { id: string; current_session_id: string };
}
function pollProfile<T>(read: (timeout: number) => Promise<T>) {
  // Match the default expect window, including time spent in earlier reads.
  const deadline = performance.now() + 5000;
  return expect.poll(() => {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new Error("Profile observation window elapsed");
    return read(ms);
  });
}
async function intent(page: Page, timeout?: number) {
  const user = await current(page, timeout);
  return await page.evaluate(
    (id) =>
      JSON.parse(localStorage.getItem(`holotes-rule-job:${id}`) ?? "null") as {
        key: string;
        id?: string;
      } | null,
    user.id,
  );
}
async function putIntent(page: Page, id = acceptedId) {
  const user = await current(page);
  await page.evaluate(
    ({ user, id }) =>
      localStorage.setItem(
        `holotes-rule-job:${user}`,
        JSON.stringify({ key: crypto.randomUUID(), id }),
      ),
    { user: user.id, id },
  );
}
function job(
  id: string,
  status: "queued" | "running" | "succeeded" = "queued",
) {
  return {
    id,
    type: "apply_classification_rules",
    status,
    error_code: null,
    result:
      status === "succeeded"
        ? {
            checked: 5,
            matched: 2,
            unmatched: 3,
            skipped_deleted: 0,
            skipped_changed: 0,
          }
        : null,
  };
}
async function fixtureUser(page: Page, name: string) {
  const csrf = (await (await page.request.get("/api/v1/auth/csrf")).json()) as {
    csrf_token: string;
  };
  const response = await page.request.post("/api/v1/users", {
    headers: {
      "x-csrf-token": csrf.csrf_token,
      origin: new URL(page.url()).origin,
    },
    data: { login: name, role: "editor", password },
  });
  expect(response.status()).toBe(201);
}

test("real backend: HTTP 202, polling, terminal result and recovery @case-jobs-terminal @phase-functional", async ({
  rulesState,
  page,
}) => {
  await login(page, rulesState.scenarioUser);
  await rules(page);
  const remaining = () => {
    const ms = Math.floor(rulesState.deadline - performance.now());
    if (ms <= 0) throw new Error("Rules observation window elapsed");
    return Math.min(60_000, ms);
  };
  const posted = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/v1/rules/apply") &&
      r.request().method() === "POST",
    { timeout: remaining() },
  );
  const [terminal, body] = await Promise.all([
    page.waitForResponse(
      async (r) => {
        if (
          !new URL(r.url()).pathname.startsWith("/api/v1/rules/jobs/") ||
          r.request().method() !== "GET"
        )
          return false;
        if (r.status() !== 200) return true;
        const { status } = await r.json();
        return status !== "queued" && status !== "running";
      },
      { timeout: remaining() },
    ),
    posted.then(async (response) => {
      expect(response.status()).toBe(202);
      const body = (await response.json()) as { id: string };
      await pollProfile(async (ms) => (await intent(page, ms))?.id).toBe(
        body.id,
      );
      return body;
    }),
    apply(page).click(),
  ]);
  expect(new URL(terminal.url()).pathname).toBe(
    `/api/v1/rules/jobs/${body.id}`,
  );
  expect(terminal.status()).toBe(200);
  expect(await terminal.json()).toMatchObject({
    id: body.id,
    status: "succeeded",
  });
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Применение правил завершено." }),
  ).toBeVisible({ timeout: remaining() });
  await expect(page.getByText(/^Проверено:/)).toBeVisible();
  await page.reload();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Применение правил завершено." }),
  ).toBeVisible({ timeout: remaining() });
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Операции" })
    .click();
  await rules(page);
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Применение правил завершено." }),
  ).toBeVisible({ timeout: remaining() });
  expect((await intent(page))?.id).toBe(body.id);
});

test("real backend: lost accepted response and same-user re-login reuse the key and job @case-jobs-retry-accepted @phase-functional", async ({
  rulesState,
  page,
  context,
}) => {
  await login(page, rulesState.scenarioUser);
  await rules(page);
  let serverId = "";
  const keys: string[] = [];
  await page.route(applyPath, async (route) => {
    keys.push(route.request().headers()["idempotency-key"]!);
    const response = await route.fetch();
    expect(response.status()).toBe(202);
    const result = (await response.json()) as { id: string };
    if (!serverId) {
      serverId = result.id;
      await route.abort("failed");
    } else {
      expect(result.id).toBe(serverId);
      await route.fulfill({ response });
    }
  });
  await apply(page).click();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "Результат постановки неизвестен" }),
  ).toBeVisible();
  expect((await intent(page))?.key).toBe(keys[0]);
  const previous = await current(page);
  const oldSession = previous.current_session_id;
  expect(oldSession).toBeTruthy();
  const second = await context.newPage();
  await second.goto("/rules");
  const isLogin = (request: Request) =>
    request.method() === "POST" &&
    new URL(request.url()).pathname === "/api/v1/auth/login";
  let loginPosts = 0;
  let firstLogin: Request | undefined;
  let authenticated = false;
  second.on("request", (request) => {
    if (!isLogin(request)) return;
    loginPosts++;
    firstLogin ??= request;
  });
  second.on("response", (response) => {
    if (response.request() === firstLogin && response.status() === 200)
      authenticated = true;
  });
  const [logout] = await Promise.all([
    second.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === "/api/v1/auth/logout",
    ),
    second.getByRole("button", { name: "Выйти", exact: true }).click(),
  ]);
  expect((await logout.response())?.status()).toBe(204);
  await second
    .getByLabel("Логин", { exact: true })
    .fill(rulesState.scenarioUser);
  await second.getByLabel("Пароль", { exact: true }).fill(password!);
  expect(loginPosts).toBe(0);
  const [profileRequest] = await Promise.all([
    second.waitForRequest(
      (request) =>
        authenticated &&
        request.method() === "GET" &&
        new URL(request.url()).pathname === "/api/v1/profile",
    ),
    second.waitForRequest(isLogin).then(async (request) => {
      expect((await request.response())?.status()).toBe(200);
    }),
    second.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  const profileResponse = await profileRequest.response();
  if (!profileResponse) throw new Error("Re-login profile request failed");
  expect(profileResponse.status()).toBe(200);
  const profile = await profileResponse.json();
  expect(profile.id).toBe(previous.id);
  expect(profile.login).toBe(rulesState.scenarioUser);
  expect(profile.current_session_id).toBeTruthy();
  expect(profile.current_session_id).not.toBe(oldSession);
  await expect(second.getByRole("navigation")).toBeVisible();
  expect(loginPosts).toBe(1);
  await pollProfile(
    async (ms) => (await current(second, ms)).current_session_id,
  ).not.toBe(oldSession);
  await page.goto("/rules");
  await expect(apply(page)).toHaveText("Повторить постановку");
  await apply(page).click();
  await pollProfile(async (ms) => (await intent(page, ms))?.id).toBe(serverId);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  expect(loginPosts).toBe(1);
});

test("real backend: two tabs share one idempotent job @case-jobs-two-tabs @phase-functional", async ({
  rulesState,
  page,
  context,
}) => {
  await login(page, rulesState.scenarioUser);
  await rules(page);
  const second = await context.newPage();
  await second.goto("/rules");
  await expect(apply(second)).toBeVisible();
  const both = deferred<void>();
  const firstPost = deferred<void>();
  const keys: string[] = [];
  const ids: string[] = [];
  await context.route(applyPath, async (route) => {
    keys.push(route.request().headers()["idempotency-key"]!);
    if (keys.length === 1) firstPost.resolve();
    if (keys.length === 2) both.resolve();
    await both.promise;
    const response = await route.fetch();
    expect(response.status()).toBe(202);
    ids.push(((await response.json()) as { id: string }).id);
    await route.fulfill({ response });
  });
  try {
    await apply(page).click();
    await firstPost.promise;
    await apply(second).click();
    await expect.poll(() => ids.length).toBe(2);
    expect(new Set(keys).size).toBe(1);
    expect(new Set(ids).size).toBe(1);
    await pollProfile(async (ms) => (await intent(page, ms))?.id).toBe(ids[0]);
  } finally {
    both.resolve();
  }
});

test("different user and same-user re-login in another tab cannot reuse stale session @case-jobs-session-reuse @phase-functional", async ({
  rulesState,
  page,
  context,
}) => {
  await login(page, rulesState.scenarioUser);
  const other = `job-${randomUUID().slice(0, 8)}`;
  await fixtureUser(rulesState.administrator, other);
  await rules(page);
  const firstProfile = await current(page);
  const second = await context.newPage();
  await second.goto("/rules");
  await second.getByRole("button", { name: "Выйти", exact: true }).click();
  await second.getByLabel("Логин", { exact: true }).fill(other);
  await second.getByLabel("Пароль", { exact: true }).fill(password!);
  await second.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(second.getByRole("navigation")).toBeVisible();
  await pollProfile(async (ms) => (await current(second, ms)).id).not.toBe(
    firstProfile.id,
  );
  await pollProfile(async (ms) => (await current(page, ms)).id).not.toBe(
    firstProfile.id,
  );
  const staleHeaders = {
    "x-expected-user-id": firstProfile.id,
    "x-expected-session-id": firstProfile.current_session_id,
  };
  const staleCsrf = await page.request.get("/api/v1/auth/csrf", {
    headers: staleHeaders,
  });
  expect(staleCsrf.status()).toBe(409);
  expect(await staleCsrf.json()).toEqual({ code: "session_changed" });
  const freshCsrf = (await (
    await page.request.get("/api/v1/auth/csrf")
  ).json()) as { csrf_token: string };
  const rejected = await page.request.post("/api/v1/rules/apply", {
    headers: {
      ...staleHeaders,
      "x-csrf-token": freshCsrf.csrf_token,
      "idempotency-key": randomUUID(),
      origin: new URL(page.url()).origin,
    },
    data: {},
  });
  expect(rejected.status()).toBe(409);
  expect(await rejected.json()).toEqual({ code: "session_changed" });
  await second.getByRole("button", { name: "Выйти", exact: true }).click();
  await second
    .getByLabel("Логин", { exact: true })
    .fill(rulesState.scenarioUser);
  await second.getByLabel("Пароль", { exact: true }).fill(password!);
  await second.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(second.getByRole("navigation")).toBeVisible();
  await pollProfile(
    async (ms) => (await current(second, ms)).current_session_id,
  ).not.toBe(firstProfile.current_session_id);
  await pollProfile(async (ms) => (await current(page, ms)).id).toBe(
    firstProfile.id,
  );
});

for (const status of [408, 409, 429, 503] as const) {
  test(`POST HTTP ${status} retains intent and shows a meaningful error @case-jobs-post-${status} @phase-functional`, async ({
    rulesState,
    page,
  }) => {
    await login(page, rulesState.scenarioUser);
    await rules(page);
    await page.route(applyPath, (route) =>
      route.fulfill({
        status,
        json: { code: status === 409 ? "conflict" : "error" },
      }),
    );
    await apply(page).click();
    const message = {
      403: "Недостаточно прав",
      408: "Результат постановки неизвестен",
      409: "Ключ запроса конфликтует",
      429: "Очередь заполнена",
      503: "Результат постановки неизвестен",
    }[status];
    await expect(
      page.getByRole("alert").filter({ hasText: message }),
    ).toBeVisible();
    expect((await intent(page))?.key).toBeTruthy();
  });
}
for (const status of [404, 429, 503] as const) {
  test(`poll HTTP ${status} hides stale data and offers recovery @case-jobs-poll-${status} @phase-functional`, async ({
    rulesState,
    page,
  }) => {
    await login(page, rulesState.scenarioUser);
    await putIntent(page);
    await page.route(jobsPath, (route) =>
      route.fulfill({ status, json: { code: "error" } }),
    );
    await page.goto("/rules");
    const message = {
      403: "Недостаточно прав",
      404: "Задача не найдена",
      429: "Очередь заполнена",
      503: "Не удалось получить состояние задачи",
    }[status];
    await expect(
      page.getByRole("alert").filter({ hasText: message }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Обновить состояние" }),
    ).toBeVisible();
    await expect(page.getByText("Применение правил завершено.")).toHaveCount(0);
    if (status === 404)
      await expect(
        page.getByRole("button", { name: "Удалить локальную привязку" }),
      ).toBeVisible();
  });
}

test("403 on polling triggers a profile recheck without displaying stale job data @case-jobs-poll-forbidden @phase-functional", async ({
  rulesState,
  page,
}) => {
  await login(page, rulesState.scenarioUser);
  await putIntent(page);
  let reads = 0;
  await page.route(jobsPath, async (route) => {
    reads++;
    if (reads === 1)
      await route.fulfill({ status: 403, json: { code: "forbidden" } });
    else await route.fulfill({ json: job(acceptedId) });
  });
  const checked = page.waitForResponse(
    (response) => response.url().endsWith("/api/v1/profile") && reads > 0,
  );
  await page.goto("/rules");
  expect((await checked).status()).toBe(200);
  await expect(page.getByText("Применение правил завершено.")).toHaveCount(0);
  expect(reads).toBeGreaterThan(0);
});

test("403 on submission requests a fresh profile and preserves the intent @case-jobs-submit-forbidden @phase-functional", async ({
  rulesState,
  page,
}) => {
  await login(page, rulesState.scenarioUser);
  await rules(page);
  let sent = false;
  await page.route(applyPath, async (route) => {
    sent = true;
    await route.fulfill({ status: 403, json: { code: "forbidden" } });
  });
  const checked = page.waitForResponse(
    (response) => response.url().endsWith("/api/v1/profile") && sent,
  );
  await apply(page).click();
  expect((await checked).status()).toBe(200);
  expect((await intent(page))?.key).toBeTruthy();
  await expect(page.getByText("Применение правил завершено.")).toHaveCount(0);
});

test("network failure and invalid POST payload preserve retry key @case-jobs-post-failure @phase-functional", async ({
  rulesState,
  page,
}) => {
  await login(page, rulesState.scenarioUser);
  await rules(page);
  let attempts = 0;
  await page.route(applyPath, async (route) => {
    attempts++;
    if (attempts === 1) await route.abort("failed");
    else await route.fulfill({ status: 202, json: { id: "not-a-uuid" } });
  });
  await apply(page).click();
  await expect(page.getByRole("alert")).toContainText(
    "Результат постановки неизвестен",
  );
  const key = (await intent(page))?.key;
  await apply(page).click();
  await expect.poll(() => attempts).toBe(2);
  await expect(page.getByRole("alert")).toContainText(
    "Результат постановки неизвестен",
  );
  expect((await intent(page))?.key).toBe(key);
});

test("invalid polling body stops polling and manual refresh recovers @case-jobs-poll-invalid @phase-functional", async ({
  rulesState,
  page,
}) => {
  await login(page, rulesState.scenarioUser);
  await putIntent(page);
  let reads = 0;
  await page.route(jobsPath, async (route) => {
    reads++;
    await route.fulfill({
      status: 200,
      json:
        reads === 1
          ? { ...job(acceptedId, "succeeded"), result: { checked: -1 } }
          : job(acceptedId, "succeeded"),
    });
  });
  await page.goto("/rules");
  await expect(
    page.getByRole("button", { name: "Обновить состояние" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Обновить состояние" }).click();
  await expect(
    page.getByText("Проверено: 5; совпадений: 2; без совпадений: 3"),
  ).toBeVisible();
  expect(reads).toBe(2);
});

for (const failure of ["locks", "storage"] as const) {
  test(`unavailable ${failure} prevents submission @case-jobs-unavailable-${failure} @phase-functional`, async ({
    rulesState,
    page,
  }) => {
    await login(page, rulesState.scenarioUser);
    await page.addInitScript((mode) => {
      if (mode === "locks")
        Object.defineProperty(navigator, "locks", { value: undefined });
      else {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith("holotes-rule-job:")) throw new Error("blocked");
          original.call(this, key, value);
        };
      }
    }, failure);
    let posts = 0;
    await page.route(applyPath, async (route) => {
      posts++;
      await route.continue();
    });
    await page.goto("/rules");
    await apply(page).click();
    await expect(page.getByRole("alert")).toContainText(
      failure === "locks" ? "блокировку" : "Хранилище браузера недоступно",
    );
    expect(posts).toBe(0);
  });
}

test("polling deadline uses a virtual clock and manual refresh @case-jobs-poll-deadline @phase-functional", async ({
  rulesState,
  page,
}) => {
  await page.clock.install();
  await login(page, rulesState.scenarioUser);
  await putIntent(page);
  let reads = 0;
  await page.route(jobsPath, async (route) => {
    reads++;
    await route.fulfill({
      json: job(acceptedId, reads === 1 ? "running" : "succeeded"),
    });
  });
  await page.goto("/rules");
  await expect(page.getByText("Правила применяются.")).toBeVisible();
  await page.clock.fastForward("10:00");
  await expect(
    page.getByRole("button", { name: "Обновить состояние" }),
  ).toBeVisible();
  expect(reads).toBe(1);
  await page.getByRole("button", { name: "Обновить состояние" }).click();
  await expect(page.getByText("Применение правил завершено.")).toBeVisible();
  expect(reads).toBe(2);
});

test("timed-out polling request is aborted and manual refresh recovers @case-jobs-poll-timeout @phase-functional", async ({
  rulesState,
  page,
}) => {
  await page.clock.install();
  await login(page, rulesState.scenarioUser);
  await putIntent(page);
  const intercepted = deferred<void>();
  const release = deferred<void>();
  let reads = 0;
  await page.route(jobsPath, async (route) => {
    reads++;
    if (reads === 1) {
      intercepted.resolve();
      await release.promise;
      try {
        await route.fulfill({ json: job(acceptedId) });
      } catch {
        /* Request timed out. */
      }
    } else await route.fulfill({ json: job(acceptedId, "succeeded") });
  });
  try {
    await page.goto("/rules");
    await intercepted.promise;
    const cancelled = page.waitForEvent("requestfailed", (request) =>
      request.url().includes("/api/v1/rules/jobs/"),
    );
    await page.clock.fastForward("00:10");
    await cancelled;
    await expect(
      page.getByRole("button", { name: "Обновить состояние" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Обновить состояние" }).click();
    await expect(page.getByText("Применение правил завершено.")).toBeVisible();
    expect(reads).toBe(2);
  } finally {
    release.resolve();
  }
});

for (const lateStatus of [401, 202] as const) {
  test(`late ${lateStatus} from an old session cannot affect the new session @case-jobs-late-${lateStatus} @phase-functional`, async ({
    rulesState,
    page,
    context,
  }) => {
    await login(page, rulesState.scenarioUser);
    const oldUser = await current(page);
    markCi9Profile(context, "old", oldUser);
    const other = `late-${randomUUID().slice(0, 8)}`;
    await fixtureUser(rulesState.administrator, other);
    await rules(page);
    const intercepted = deferred<void>();
    const release = deferred<void>();
    const routeFinished = deferred<void>();
    const outcome = deferred<"response" | "cancelled">();
    page.on("response", (response) => {
      if (
        response.url().endsWith("/api/v1/rules/apply") &&
        response.request().method() === "POST"
      )
        outcome.resolve("response");
    });
    page.on("requestfailed", (request) => {
      if (
        request.url().endsWith("/api/v1/rules/apply") &&
        request.method() === "POST"
      )
        outcome.resolve("cancelled");
    });
    let acceptedIdFromServer: string | undefined;
    await page.route(applyPath, async (route) => {
      markCi9Observation(context, "intercepted");
      const response = lateStatus === 202 ? await route.fetch() : undefined;
      if (response) {
        markCi9Observation(context, "apply", response.status());
        expect(response.status()).toBe(202);
        acceptedIdFromServer = ((await response.json()) as { id: string }).id;
      }
      intercepted.resolve();
      await release.promise;
      try {
        if (response) await route.fulfill({ response });
        else
          await route.fulfill({
            status: 401,
            json: { code: "unauthorized" },
          });
      } catch {
        /* The old fetch may already be aborted. */
      } finally {
        routeFinished.resolve();
      }
    });
    let released = false;
    try {
      await apply(page).click();
      await intercepted.promise;
      const next = await context.newPage();
      await next.goto("/rules");
      await next.getByRole("button", { name: "Выйти", exact: true }).click();
      await next.getByLabel("Логин", { exact: true }).fill(other);
      await next.getByLabel("Пароль", { exact: true }).fill(password!);
      await next.getByRole("button", { name: "Войти", exact: true }).click();
      await expect(next.getByRole("navigation")).toBeVisible();
      await pollProfile(async (ms) => (await current(next, ms)).id).not.toBe(
        oldUser.id,
      );
      const newUser = await current(next);
      markCi9Profile(context, "new", newUser);
      await expect(page.getByRole("navigation")).toBeVisible();
      await expect(page.locator(".account")).toContainText(other);
      await pollProfile(async (ms) => (await current(page, ms)).id).toBe(
        newUser.id,
      );
      release.resolve();
      markCi9Observation(context, "release");
      released = true;
      await routeFinished.promise;
      expect(["response", "cancelled"]).toContain(await outcome.promise);
      await expect(page.getByRole("navigation")).toBeVisible();
      const expectedId = (await current(next)).id;
      await pollProfile(async (ms) => (await current(page, ms)).id).toBe(
        expectedId,
      );
      await expect(
        page.getByRole("heading", { name: "Вход", exact: true }),
      ).toHaveCount(0);
      const stored = await page.evaluate(
        (id) =>
          JSON.parse(
            localStorage.getItem(`holotes-rule-job:${id}`) ?? "null",
          ) as { id?: string } | null,
        oldUser.id,
      );
      if (acceptedIdFromServer)
        expect(stored?.id).not.toBe(acceptedIdFromServer);
    } finally {
      if (!released) {
        try {
          await captureCi9Observation(context);
        } catch {
          // The fixture captures a bounded fallback before context teardown.
        }
        release.resolve();
      }
    }
  });
}

test("another tab restores login outside Rules without reload or a job @case-jobs-restore-outside-rules @phase-functional", async ({
  rulesState,
  page,
  context,
}) => {
  await login(page, rulesState.scenarioUser);
  const oldUser = await current(page);
  const other = `auth-${randomUUID().slice(0, 8)}`;
  await fixtureUser(rulesState.administrator, other);
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Операции" })
    .click();
  const second = await context.newPage();
  await second.goto("/operations");
  await second.getByRole("button", { name: "Выйти", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Вход", exact: true }),
  ).toBeVisible();
  await second.getByLabel("Логин", { exact: true }).fill(other);
  await second.getByLabel("Пароль", { exact: true }).fill(password!);
  await second.getByRole("button", { name: "Войти", exact: true }).click();
  await expect(second.getByRole("navigation")).toBeVisible();
  const newUser = await current(second);
  expect(newUser.id).not.toBe(oldUser.id);
  await expect(page.getByRole("navigation")).toBeVisible();
  await expect(page.locator(".account")).toContainText(other);
  await pollProfile(async (ms) => (await current(page, ms)).id).toBe(
    newUser.id,
  );
  await expect(
    page.getByRole("heading", { name: "Вход", exact: true }),
  ).toHaveCount(0);
});

test("stale profile response cannot restore an old session @case-jobs-stale-profile @phase-functional", async ({
  rulesState,
  page,
  context,
}) => {
  await login(page, rulesState.scenarioUser);
  const oldUser = await current(page);
  const other = `profile-${randomUUID().slice(0, 8)}`;
  await fixtureUser(rulesState.administrator, other);
  const intercepted = deferred<void>();
  const release = deferred<void>();
  const finished = deferred<void>();
  const outcome = deferred<"response" | "cancelled">();
  let held = false;
  let heldRequest: Request | undefined;
  page.on("response", (response) => {
    if (response.request() === heldRequest) outcome.resolve("response");
  });
  page.on("requestfailed", (request) => {
    if (request === heldRequest) outcome.resolve("cancelled");
  });
  await page.route("**/api/v1/profile", async (route) => {
    if (held) {
      await route.continue();
      return;
    }
    held = true;
    heldRequest = route.request();
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    intercepted.resolve();
    await release.promise;
    try {
      await route.fulfill({ response });
    } catch {
      /* The request may be aborted. */
    } finally {
      finished.resolve();
    }
  });
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await intercepted.promise;
    const second = await context.newPage();
    await second.goto("/operations");
    await second.getByRole("button", { name: "Выйти", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Вход", exact: true }),
    ).toBeVisible();
    await second.getByLabel("Логин", { exact: true }).fill(other);
    await second.getByLabel("Пароль", { exact: true }).fill(password!);
    await second.getByRole("button", { name: "Войти", exact: true }).click();
    await expect(second.getByRole("navigation")).toBeVisible();
    const newUser = await current(second);
    expect(newUser.id).not.toBe(oldUser.id);
    await expect(page.locator(".account")).toContainText(other);
    release.resolve();
    await finished.promise;
    expect(["response", "cancelled"]).toContain(await outcome.promise);
    await expect(page.locator(".account")).toContainText(other);
    await pollProfile(async (ms) => (await current(page, ms)).id).toBe(
      newUser.id,
    );
    await expect(
      page.getByRole("heading", { name: "Вход", exact: true }),
    ).toHaveCount(0);
  } finally {
    release.resolve();
  }
});

test("navigating away cancels an outstanding polling request @case-jobs-navigation-cancel @phase-functional", async ({
  rulesState,
  page,
}) => {
  await login(page, rulesState.scenarioUser);
  await putIntent(page);
  const intercepted = deferred<void>();
  const release = deferred<void>();
  await page.route(jobsPath, async (route) => {
    intercepted.resolve();
    await release.promise;
    try {
      await route.fulfill({ json: job(acceptedId, "succeeded") });
    } catch {
      /* Aborted on navigation. */
    }
  });
  try {
    await page.goto("/rules");
    await intercepted.promise;
    const cancelled = page.waitForEvent("requestfailed", (request) =>
      request.url().includes("/api/v1/rules/jobs/"),
    );
    await page
      .getByRole("navigation")
      .getByRole("link", { name: "Операции" })
      .click();
    await cancelled;
    release.resolve();
    await expect(page.getByText("Применение правил завершено.")).toHaveCount(0);
  } finally {
    release.resolve();
  }
});
