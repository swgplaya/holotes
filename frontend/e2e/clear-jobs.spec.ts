// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { randomUUID } from "node:crypto";
import { type APIResponse, type Page, type Route } from "@playwright/test";
import { expect, test } from "./scenario";
import {
  deferred,
  signIn,
  clearPath,
  clearWindow,
  acceptedClear,
  imports,
  confirm,
  profile,
  intent,
} from "./job-stories";

const password = process.env.HOLOTES_E2E_PASSWORD;
if (!password) throw new Error("Missing ephemeral fixture password");
const statusPath = "**/api/v1/transactions/clear-jobs/*";
function login(page: Page, user?: string) {
  return signIn(page, password!, user);
}

test("retry rechecks the displayed command under the cross-tab lock @case-clear-cross-tab-retry @phase-functional", async ({
  page,
}) => {
  await login(page);
  await imports(page);
  const user = await profile(page);
  let requests = 0;
  await page.route(clearPath, async (route) => {
    requests++;
    await route.abort("failed");
  });
  await confirm(page);
  await expect(page.getByRole("alert")).toContainText(
    "Результат отправки неизвестен",
  );
  const original = await intent(page, user.id);
  expect(original).toBeTruthy();
  const replacement = {
    key: randomUUID(),
    revision: original!.revision === "0" ? "1" : "0",
  };
  // Same-document writes do not fire a storage event: this reproduces a delayed event from another tab.
  await page.evaluate(
    ({ id, replacement }) =>
      localStorage.setItem(
        `holotes-clear-bank-job:${id}`,
        JSON.stringify(replacement),
      ),
    { id: user.id, replacement },
  );
  await page
    .getByRole("button", {
      name: "Повторить отправку подтверждённой очистки",
    })
    .click();
  await expect
    .poll(async () => await intent(page, user.id))
    .toEqual(replacement);
  expect(requests).toBe(1);
});

test("a conflict requires a new confirmation and idempotency key @case-clear-conflict @phase-functional", async ({
  page,
}) => {
  const remaining = clearWindow();
  await login(page);
  await imports(page);
  const keys: string[] = [];
  await page.route(clearPath, async (route) => {
    keys.push(route.request().headers()["idempotency-key"]!);
    if (keys.length === 1)
      await route.fulfill({ status: 409, json: { code: "conflict" } });
    else await route.continue();
  });
  await confirm(page);
  await expect(page.getByRole("alert")).toContainText(
    "Область или ключ очистки изменились",
  );
  await acceptedClear(page, remaining, () => confirm(page));
  await expect.poll(() => keys.length).toBe(2);
  expect(keys[1]).not.toBe(keys[0]);
  await expect(page.getByText("Очистка завершена.")).toBeVisible({
    timeout: remaining(),
  });
});

test("a matching storage event does not cancel polling and navigation refreshes both views @case-clear-storage-navigation @phase-functional", async ({
  page,
  context,
}) => {
  const remaining = clearWindow();
  await login(page);
  await imports(page);
  const second = await context.newPage();
  await second.goto("/import");
  const states = await Promise.all(
    [page, second].map((tab) =>
      tab.evaluate(() =>
        Object.fromEntries(
          Object.keys(localStorage)
            .filter((key) => key.startsWith("holotes-clear-bank-job:"))
            .map((key) => {
              try {
                const value = JSON.parse(localStorage.getItem(key) ?? "null");
                return [
                  key.slice("holotes-clear-bank-job:".length),
                  {
                    present: value !== null,
                    hasKey: typeof value?.key === "string",
                    hasRevision: typeof value?.revision === "string",
                    revision: /^\d+$/.test(value?.revision)
                      ? value.revision
                      : null,
                    hasId: typeof value?.id === "string",
                  },
                ];
              } catch {
                return ["invalid", { invalid: true }];
              }
            }),
        ),
      ),
    ),
  );
  await test.info().attach("clear-intent-tabs", {
    body: JSON.stringify(states),
    contentType: "application/json",
  });
  await expect(
    second.getByRole("button", { name: "Очистить банковские данные" }),
  ).toBeVisible();
  const entered = deferred();
  const release = deferred();
  let held = false;
  await page.route(statusPath, async (route) => {
    if (held) {
      await route.continue();
      return;
    }
    held = true;
    const response = await route.fetch();
    entered.resolve();
    await release.promise;
    try {
      await route.fulfill({ response });
    } catch {
      /* Navigation or session may abort it. */
    }
  });
  try {
    await confirm(page);
    await entered.promise;
    const user = await profile(page);
    const saved = await intent(page, user.id);
    expect(saved?.id).toBeTruthy();
    await second.evaluate(
      ({ id, saved }) =>
        localStorage.setItem(
          `holotes-clear-bank-job:${id}`,
          JSON.stringify(saved, null, 2),
        ),
      { id: user.id, saved },
    );
    const initialOperations = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/v1/transactions",
      { timeout: remaining() },
    );
    await page
      .getByRole("navigation")
      .getByRole("link", { name: "Операции" })
      .click();
    expect((await initialOperations).status()).toBe(200);
    const operationRead = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/v1/transactions",
      { timeout: remaining() },
    );
    const batchesRead = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/v1/imports",
      { timeout: remaining() },
    );
    release.resolve();
    const [operations, batches] = await Promise.all([
      operationRead,
      batchesRead,
    ]);
    expect(operations.status()).toBe(200);
    expect(batches.status()).toBe(200);
    await imports(page);
    await expect(page.getByText("Очистка завершена.")).toBeVisible({
      timeout: remaining(),
    });
  } finally {
    release.resolve();
  }
});

test("late accepted response cannot attach an old command to a new session @case-clear-late-accepted @phase-functional", async ({
  page,
  context,
}) => {
  await login(page);
  const old = await profile(page);
  const csrf = (await (await page.request.get("/api/v1/auth/csrf")).json()) as {
    csrf_token: string;
  };
  const name = `clear-${randomUUID().slice(0, 10)}`;
  const created = await page.request.post("/api/v1/users", {
    headers: {
      origin: new URL(page.url()).origin,
      "x-csrf-token": csrf.csrf_token,
    },
    data: { login: name, password, role: "administrator" },
  });
  expect(created.status()).toBe(201);
  await imports(page);
  const entered = deferred();
  const release = deferred();
  let id = "";
  await page.route(clearPath, async (route) => {
    const response = await route.fetch();
    expect(response.status()).toBe(202);
    id = ((await response.json()) as { id: string }).id;
    entered.resolve();
    await release.promise;
    try {
      await route.fulfill({ response });
    } catch {
      /* Old session request was aborted. */
    }
  });
  try {
    await confirm(page);
    await entered.promise;
    const second = await context.newPage();
    await second.goto("/import");
    await second.getByRole("button", { name: "Выйти", exact: true }).click();
    await second.getByLabel("Логин", { exact: true }).fill(name);
    await second.getByLabel("Пароль", { exact: true }).fill(password!);
    const loginResponse = second.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/auth/login" &&
        response.request().method() === "POST",
    );
    await second.getByRole("button", { name: "Войти", exact: true }).click();
    expect((await loginResponse).status()).toBe(200);
    await expect(second.locator(".account")).toContainText(name);
    const current = await profile(second);
    expect(current.id).not.toBe(old.id);
    expect(current.current_session_id).not.toBe(old.current_session_id);
    release.resolve();
    await expect(page.locator(".account")).toContainText(name);
    expect((await intent(page, old.id))?.id).not.toBe(id);
  } finally {
    release.resolve();
  }
});

for (const phase of ["scope", "csrf", "poll"] as const) {
  test(`session switch discards a late ${phase} response @case-clear-session-switch-${phase} @phase-functional`, async ({
    page,
    context,
  }) => {
    const remaining = clearWindow();
    const release = deferred();
    let failed = false;
    try {
      await login(page, phase === "poll" ? "clear-late-poll" : "e2e-admin");
      const old = await profile(page);
      const csrf = (await (
        await page.request.get("/api/v1/auth/csrf")
      ).json()) as { csrf_token: string };
      const name = `phase-${randomUUID().slice(0, 10)}`;
      const created = await page.request.post("/api/v1/users", {
        headers: {
          origin: new URL(page.url()).origin,
          "x-csrf-token": csrf.csrf_token,
        },
        data: { login: name, password, role: "administrator" },
      });
      expect(created.status()).toBe(201);
      await imports(page);
      const entered = deferred();
      let captured: { route: Route; response?: APIResponse } | undefined;
      const pattern =
        phase === "scope"
          ? "**/api/v1/transactions/clear-scope"
          : phase === "csrf"
            ? "**/api/v1/auth/csrf"
            : statusPath;
      await page.route(pattern, async (route) => {
        if (captured) {
          await route.continue();
          return;
        }
        captured = { route };
        entered.resolve();
        await release.promise;
        const { response } = captured;
        if (!response) {
          await route.abort();
          return;
        }
        try {
          await route.fulfill({ response });
        } catch {
          /* Session change aborts outstanding work. */
        }
      });
      let acceptedId: string | undefined;
      if (phase === "poll") {
        acceptedId = await acceptedClear(page, remaining, () => confirm(page));
        expect(acceptedId).toBeTruthy();
      } else if (phase === "scope")
        await page
          .getByRole("button", { name: "Очистить банковские данные" })
          .click();
      else await confirm(page);
      await entered.promise;
      if (!captured) throw new Error("Missing intercepted clear request");
      if (phase === "poll") {
        const request = captured.route.request();
        expect(request.method()).toBe("GET");
        expect(new URL(request.url()).pathname).toBe(
          `/api/v1/transactions/clear-jobs/${acceptedId}`,
        );
      }
      // Fetch in the test so a transport error fails the waiting step directly.
      captured.response = await captured.route.fetch();
      const second = await context.newPage();
      await second.goto("/import");
      await second.getByRole("button", { name: "Выйти", exact: true }).click();
      await second.getByLabel("Логин", { exact: true }).fill(name);
      await second.getByLabel("Пароль", { exact: true }).fill(password!);
      const loginResponse = second.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/v1/auth/login" &&
          response.request().method() === "POST",
      );
      await second.getByRole("button", { name: "Войти", exact: true }).click();
      expect((await loginResponse).status()).toBe(200);
      await expect(second.locator(".account")).toContainText(name);
      const current = await profile(second);
      expect(current.id).not.toBe(old.id);
      expect(current.current_session_id).not.toBe(old.current_session_id);
      release.resolve();
      await expect(page.locator(".account")).toContainText(name);
      await expect(page.getByRole("dialog")).not.toBeVisible();
      expect((await profile(page)).id).toBe((await profile(second)).id);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      release.resolve();
      if (phase === "poll") {
        try {
          const current = await page.request.get("/api/v1/profile");
          if (current.status() !== 401) {
            expect(current.status()).toBe(200);
            const csrfResponse = await page.request.get("/api/v1/auth/csrf");
            expect(csrfResponse.status()).toBe(200);
            const proof = await csrfResponse.json();
            const logout = await page.request.post("/api/v1/auth/logout", {
              headers: {
                origin: new URL(page.url()).origin,
                "x-csrf-token": proof.csrf_token,
              },
            });
            expect(logout.status()).toBe(204);
          }
        } catch (error) {
          if (!failed) throw error;
          console.error("Session cleanup failed", error);
        }
      }
    }
  });
}
