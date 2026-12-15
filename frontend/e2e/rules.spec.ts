// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { randomUUID } from "node:crypto";
import { type Page } from "@playwright/test";
import { expect, test } from "./scenario";

const password = process.env.HOLOTES_E2E_PASSWORD!;

async function signIn(page: Page, login: string) {
  await page.getByLabel("Логин", { exact: true }).fill(login);
  await page.getByLabel("Пароль", { exact: true }).fill(password);
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/v1/auth/login" &&
        r.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Войти", exact: true }).click(),
  ]);
  expect(response.status()).toBe(200);
  await expect(page.getByRole("navigation")).toBeVisible();
}

async function principal(page: Page) {
  const response = await page.request.get("/api/v1/profile");
  expect(response.status()).toBe(200);
  const { id, current_session_id, login } = (await response.json()) as {
    id: string;
    current_session_id: string;
    login: string;
  };
  return { id, sessionId: current_session_id, login };
}

async function holdApplyResponse(page: Page) {
  return await page.evaluateHandle(() => {
    const fetch = window.fetch.bind(window);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let received!: (value: { status: number; id: string }) => void;
    let failed!: (reason: unknown) => void;
    const buffered = new Promise<{ status: number; id: string }>(
      (resolve, reject) => {
        received = resolve;
        failed = reject;
      },
    );
    let processed!: (id: string) => void;
    const afterProcessing = new Promise<string>((resolve) => {
      processed = resolve;
    });
    let signal: AbortSignal | undefined;
    let bodyRead = false;

    window.fetch = async (input, init) => {
      if (input !== "/api/v1/rules/apply" || init?.method !== "POST" || signal)
        return fetch(input, init);

      try {
        if (!init.signal) throw new Error("Rules apply has no abort signal");
        signal = init.signal;
        const response = await fetch(input, init);
        const body = (await response.json()) as { id: string };
        // The real network response is fully read before the session changes.
        // Cancellation cannot invalidate this buffered result.
        received({ status: response.status, id: body.id });
        await held;
        response.json = async () => {
          bodyRead = true;
          // Run after the promise continuations of fetchJson and submit have
          // consumed the body and reached the stale-session check.
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            channel.port1.close();
            channel.port2.close();
            processed(body.id);
          };
          channel.port2.postMessage(null);
          return body;
        };
        return response;
      } catch (error) {
        failed(error);
        throw error;
      }
    };

    return {
      buffered,
      afterProcessing,
      state: () => ({ aborted: signal?.aborted, bodyRead }),
      release,
      restore: () => {
        window.fetch = fetch;
        release();
      },
    };
  });
}

test("delivered late HTTP 202 from a previous session is discarded by Rules @case-rules-late-accepted @phase-functional", async ({
  browser,
  baseURL,
  page,
  context,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const oldLogin = `rules-old-${suffix}`;
  const newLogin = `rules-new-${suffix}`;
  const adminContext = await browser.newContext({
    baseURL,
    ignoreHTTPSErrors: true,
  });
  try {
    const admin = await adminContext.newPage();
    await admin.goto("/");
    await signIn(admin, "e2e-admin");
    const proof = await admin.request.get("/api/v1/auth/csrf");
    expect(proof.status()).toBe(200);
    const { csrf_token } = (await proof.json()) as { csrf_token: string };
    for (const login of [oldLogin, newLogin]) {
      const created = await admin.request.post("/api/v1/users", {
        headers: {
          origin: new URL(admin.url()).origin,
          "x-csrf-token": csrf_token,
        },
        data: { login, role: "editor", password },
      });
      expect(created.status()).toBe(201);
    }
  } finally {
    await adminContext.close();
  }

  await page.goto("/");
  await signIn(page, oldLogin);
  const oldUser = await principal(page);
  expect(oldUser.login).toBe(oldLogin);
  const rulesLink = page
    .getByRole("navigation")
    .getByRole("link", { name: "Правила" });
  await rulesLink.click();
  const apply = page.getByRole("button", {
    name: "Применить правила",
    exact: true,
  });
  const held = await holdApplyResponse(page);
  const polls: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/rules/jobs/")) polls.push(pathname);
  });

  try {
    const [accepted] = await Promise.all([
      held.evaluate((gate) => gate.buffered),
      apply.click(),
    ]);
    expect(accepted.status).toBe(202);
    expect(accepted.id).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);

    const next = await context.newPage();
    await next.goto("/rules");
    const [logout] = await Promise.all([
      next.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === "/api/v1/auth/logout" &&
          r.request().method() === "POST",
      ),
      next.getByRole("button", { name: "Выйти", exact: true }).click(),
    ]);
    expect(logout.status()).toBe(204);
    await signIn(next, newLogin);
    const newUser = await principal(next);
    expect(newUser.login).toBe(newLogin);
    expect(newUser.id).not.toBe(oldUser.id);
    expect(newUser.sessionId).not.toBe(oldUser.sessionId);
    await expect(page.locator(".account")).toContainText(newLogin);
    expect(await principal(page)).toEqual(newUser);
    await expect(page).toHaveURL(/\/rules$/);

    const oldKey = `holotes-rule-job:${oldUser.id}`;
    const newKey = `holotes-rule-job:${newUser.id}`;
    const jobState = () =>
      page.evaluate(
        ([oldKey, newKey]) => ({
          oldIntent: localStorage.getItem(oldKey),
          newIntent: localStorage.getItem(newKey),
        }),
        [oldKey, newKey] as const,
      );
    const before = await jobState();
    expect(before.oldIntent).toBeTruthy();
    expect(JSON.parse(before.oldIntent!)).toEqual({
      key: expect.any(String),
    });
    expect(before.newIntent).toBeNull();
    const main = page.getByRole("main");
    await expect(apply).toBeEnabled();
    await expect(main.getByRole("status")).toHaveCount(0);
    await expect(main.getByRole("alert")).toHaveCount(0);
    await expect
      .poll(() => held.evaluate((gate) => gate.state()))
      .toEqual({
        aborted: true,
        bodyRead: false,
      });

    const processedId = await held.evaluate((gate) => {
      gate.release();
      return gate.afterProcessing;
    });
    expect(processedId).toBe(accepted.id);
    // Drain any storage write the stale continuation could have enqueued.
    await page.evaluate(
      (key) => navigator.locks.request(key, () => undefined),
      oldKey,
    );

    await expect(page).toHaveURL(/\/rules$/);
    await expect(page.getByRole("navigation")).toBeVisible();
    await expect(page.locator(".account")).toContainText(newLogin);
    await expect(
      page.getByRole("heading", { name: "Вход", exact: true }),
    ).toHaveCount(0);
    await expect(apply).toBeEnabled();
    await expect(main.getByRole("status")).toHaveCount(0);
    await expect(main.getByRole("alert")).toHaveCount(0);
    expect(await principal(page)).toEqual(newUser);
    expect(await jobState()).toEqual(before);
    expect(polls).toEqual([]);
  } finally {
    if (!page.isClosed()) await held.evaluate((gate) => gate.restore());
    await held.dispose();
  }
});
