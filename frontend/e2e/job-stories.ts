// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { test, expect, type Page, type Route } from "@playwright/test";
import type { Account } from "../src/api";

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

export async function signIn(page: Page, password: string, user = "e2e-admin") {
  await page.goto("/");
  await enterCredentials(page, password, user);
}
async function enterCredentials(page: Page, password: string, user: string) {
  await page.getByLabel("Логин", { exact: true }).fill(user);
  await page.getByLabel("Пароль", { exact: true }).fill(password);
  const response = page.waitForResponse(
    (item) =>
      new URL(item.url()).pathname === "/api/v1/auth/login" &&
      item.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  expect((await response).status()).toBe(200);
  await expect(page.getByRole("navigation")).toBeVisible();
}

export async function profile(page: Page, timeout?: number) {
  const response = await page.request.get("/api/v1/profile", { timeout });
  expect(response.status()).toBe(200);
  return (await response.json()) as Account;
}
export function pollProfile<T>(read: (timeout: number) => Promise<T>) {
  // Match the default expect window, including time spent in earlier reads.
  const deadline = performance.now() + 5000;
  return expect.poll(() => {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new Error("Profile observation window elapsed");
    return read(ms);
  });
}

export const clearPath = "**/api/v1/transactions/all";
export function clearWindow() {
  const deadline = performance.now() + test.info().timeout;
  return () => {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new Error("Clear observation window elapsed");
    return Math.min(60_000, ms);
  };
}

export async function acceptedClear(
  page: Page,
  remaining: () => number,
  submit: () => Promise<void>,
) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/v1/transactions/all" &&
        r.request().method() === "DELETE",
      { timeout: remaining() },
    ),
    submit(),
  ]);
  expect(response.status()).toBe(202);
  return ((await response.json()) as { id: string }).id;
}
export async function imports(page: Page, state: "new" | "retry" = "new") {
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Импорт" })
    .click();
  await expect(
    page.getByRole("button", {
      name:
        state === "new"
          ? "Очистить банковские данные"
          : "Повторить отправку подтверждённой очистки",
    }),
  ).toBeVisible();
}
export async function confirm(page: Page) {
  await page
    .getByRole("button", { name: "Очистить банковские данные" })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Подтвердить удаление" })
    .click();
}
export async function intent(page: Page, user: string) {
  return await page.evaluate(
    (id) =>
      JSON.parse(
        localStorage.getItem(`holotes-clear-bank-job:${id}`) ?? "null",
      ) as { key: string; revision: string; id?: string } | null,
    user,
  );
}

export async function clearRetry(page: Page, password: string) {
  const remaining = clearWindow();
  await signIn(page, password);
  await imports(page);
  const user = await profile(page);
  const attempts: { key: string; revision: string; id: string }[] = [];
  let requestId = "",
    retry = false;
  await page.route(clearPath, async (route) => {
    const request = route.request();
    expect(request.method()).toBe("DELETE");
    expect(attempts.length).toBe(retry ? 1 : 0);
    const response = await route.fetch({ maxRedirects: 0 });
    if (!retry) requestId = response.headers()["x-request-id"] ?? "";
    expect(response.status()).toBe(202);
    const id = ((await response.json()) as { id: string }).id;
    attempts.push({
      key: request.headers()["idempotency-key"]!,
      revision: (request.postDataJSON() as { import_revision: string })
        .import_revision,
      id,
    });
    if (attempts.length === 1) await route.abort("failed");
    else await route.fulfill({ response });
  });
  await confirm(page);
  await expect(page.getByRole("alert")).toContainText(
    "Результат отправки неизвестен",
  );
  const stored = await intent(page, user.id);
  expect(stored?.key).toBe(attempts[0]?.key);
  expect(stored?.revision).toBe(attempts[0]?.revision);
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await enterCredentials(page, password, "e2e-admin");
  const next = await profile(page);
  expect(next.id).toBe(user.id);
  expect(next.current_session_id).not.toBe(user.current_session_id);
  await imports(page, "retry");
  expect(attempts).toHaveLength(1);
  retry = true;
  const acceptedId = await acceptedClear(page, remaining, () =>
    page
      .getByRole("button", {
        name: "Повторить отправку подтверждённой очистки",
      })
      .click(),
  );
  await expect.poll(() => attempts.length).toBe(2);
  expect(acceptedId).toBe(attempts[0]?.id);
  expect(attempts[1]).toEqual(attempts[0]);
  await expect(page.getByText("Очистка завершена.")).toBeVisible({
    timeout: remaining(),
  });
  const first = attempts[0]!;
  expect(await intent(page, user.id)).toMatchObject(first);
  expect(attempts).toHaveLength(2);
  return {
    ...first,
    actor: user.id,
    session: user.current_session_id,
    currentSession: next.current_session_id,
    requestId,
  };
}

export const applyPath = "**/api/v1/rules/apply";
export const editorPermissions: Account["permissions"] = [
  "read_data",
  "edit_data",
  "read_finance",
  "edit_finance",
  "manage_profile",
];

export async function expectRuleAlert(page: Page, message: string) {
  await expect(
    page.getByRole("alert").filter({ hasText: message }),
  ).toBeVisible();
}

export async function expectStoppedPoll(page: Page, message: string) {
  await expectRuleAlert(page, message);
  const refresh = page.getByRole("button", { name: "Обновить состояние" });
  await expect(refresh).toBeVisible();
  await expect(page.getByText("Применение правил завершено.")).toHaveCount(0);
  return refresh;
}

export async function rules(page: Page) {
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Правила" })
    .click();
  await expect(apply(page)).toBeVisible();
}
export function apply(page: Page) {
  return page.getByRole("button", {
    name: /Применить правила|Повторить постановку/,
  });
}
export async function createEditor(page: Page, name: string, password: string) {
  const csrf = await page.request.get("/api/v1/auth/csrf");
  expect(csrf.status()).toBe(200);
  const response = await page.request.post("/api/v1/users", {
    headers: {
      "x-csrf-token": (await csrf.json()).csrf_token,
      origin: new URL(page.url()).origin,
    },
    data: { login: name, role: "editor", password },
  });
  expect(response.status()).toBe(201);
  return response;
}
export async function ruleIntent(page: Page, actor: string) {
  return await page.evaluate(
    (id) =>
      JSON.parse(localStorage.getItem(`holotes-rule-job:${id}`) ?? "null") as {
        key: string;
        id?: string;
      } | null,
    actor,
  );
}

export async function twoTabs(page: Page, user: string, createdId?: string) {
  const context = page.context();
  await rules(page);
  const second = await context.newPage();
  await second.goto("/rules");
  await expect(apply(second)).toBeVisible();
  const routes: Route[] = [];
  const first = deferred<void>(),
    both = deferred<void>();
  await context.route(applyPath, (route) => {
    routes.push(route);
    if (routes.length === 1) first.resolve();
    if (routes.length === 2) both.resolve();
    if (routes.length > 2) return route.abort();
  });
  await apply(page).click();
  await first.promise;
  await apply(second).click();
  const pairs = await withinResponses(async () => {
    await both.promise;
    return Promise.all(
      routes.map(async (route, i) => {
        const req = route.request();
        expect(req.frame().page() === [page, second][i]).toBeTruthy();
        expect(req.method()).toBe("POST");
        const key = req.headers()["idempotency-key"];
        const response = await route.fetch({ maxRedirects: 0 });
        expect(response.status()).toBe(202);
        const { id } = await response.json();
        await route.fulfill({ response });
        return { key, id };
      }),
    );
  });
  const { key, id } = pairs[0]!;
  for (const value of [key, id])
    expect(value).toMatch(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  expect(pairs[1]).toEqual(pairs[0]);
  const end = performance.now() + 5000;
  const info = await profile(page, 5000);
  expect(info).toMatchObject({ login: user, role: "editor" });
  const actor = info.id;
  if (createdId !== undefined) expect(actor).toBe(createdId);
  const timeout = Math.floor(end - performance.now());
  if (timeout <= 0) throw Error("Profile deadline");
  await expect
    .poll(() => ruleIntent(page, actor), { timeout })
    .toMatchObject({ key, id });
  await context.close();
  expect(routes.length).toBe(2);

  return { actor, key, id, session: info.current_session_id };
}

export async function withinResponses<T>(read: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error("Two responses deadline")), 5000);
  });
  try {
    return await Promise.race([deadline, read()]);
  } finally {
    clearTimeout(timer!);
  }
}
