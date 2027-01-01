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
import {
  profile as current,
  pollProfile,
  ruleIntent,
  applyPath,
  apply,
  editorPermissions,
  rules,
  deferred,
  createEditor,
} from "./job-stories";

const password = process.env.HOLOTES_E2E_PASSWORD;
if (!password) throw new Error("Missing ephemeral fixture password");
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
async function intent(page: Page, timeout?: number) {
  return ruleIntent(page, (await current(page, timeout)).id);
}
async function fixtureUser(page: Page, name: string) {
  await createEditor(page, name, password!);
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
  const editor = await current(page);
  expect(editor).toMatchObject({ role: "editor", active: true });
  expect([...editor.permissions].sort()).toEqual([...editorPermissions].sort());
  expect((await ruleIntent(page, editor.id))?.id).toBe(body.id);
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
