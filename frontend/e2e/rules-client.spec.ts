// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { randomUUID } from "node:crypto";
import {
  test as base,
  expect,
  type Page,
  type Request,
  type Response,
  type Route,
} from "@playwright/test";
import type { Account } from "../src/api";
import {
  apply,
  deferred,
  editorPermissions,
  expectRuleAlert,
  expectStoppedPoll,
  ruleIntent,
  rules,
} from "./job-stories";

const test = base.extend<{ editor: Account }>({
  editor: async ({ context, baseURL }, use) => {
    const editor: Account = {
      id: randomUUID(),
      current_session_id: randomUUID(),
      login: "fixture-editor",
      role: "editor",
      active: true,
      company_name: "Fixture",
      locale: "ru",
      permissions: editorPermissions,
      version: 1,
      created_at: 1,
      updated_at: 1,
    };
    const zero = { minor_units: "0", currency: "RUB" };
    const responses = new Map<string, unknown>([
      ["/api/v1/auth/status", { initialized: true }],
      ["/api/v1/profile", editor],
      [
        "/api/v1/transactions?page=1&size=50",
        {
          items: [],
          total: 0,
          income: zero,
          expense: zero,
          net: zero,
          balance: zero,
        },
      ],
      ["/api/v1/imports?page=1", { items: [], total: 0 }],
      ["/api/v1/rules", []],
      ["/api/v1/categories", []],
    ]);
    // The full suite also has a live API. Never fall through to it.
    const unexpected: string[] = [];
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname + url.search;
      if (url.origin === baseURL && request.method() === "GET") {
        if (responses.has(path))
          return route.fulfill({ json: responses.get(path) });
        if (path === "/backend-build-info.json")
          return route.fulfill({ status: 404 });
        if (
          [
            "/operations",
            "/rules",
            "/build-info.json",
            "/fonts/InterVariable.woff2",
          ].includes(path) ||
          /^\/assets\/[\w.-]+\.(js|css)$/.test(path)
        )
          return route.continue();
      }
      unexpected.push(request.resourceType());
      return route.abort();
    });
    await use(editor);
    expect(unexpected).toEqual([]);
  },
});
test.use({ serviceWorkers: "block" });

function expectActor(request: Request, editor: Account) {
  expect(request.headers()).toMatchObject({
    "x-expected-user-id": editor.id,
    "x-expected-session-id": editor.current_session_id,
  });
}

const csrf = "a".repeat(64);
const proofPath = "/api/v1/auth/csrf";
const submitPath = "/api/v1/rules/apply";
const jobPath = (id: string) => "/api/v1/rules/jobs/" + id;
const refresh = (page: Page) =>
  page.getByRole("button", { name: "Обновить состояние" });
const success = (page: Page) => page.getByText("Применение правил завершено.");

async function routeSubmission(
  page: Page,
  origin: string,
  respond: (route: Route, attempt: number) => Promise<void>,
) {
  const requests: Request[] = [];
  let posts = 0;
  await page.route(origin + proofPath, (route) => {
    requests.push(route.request());
    return route.fulfill({ json: { csrf_token: csrf } });
  });
  await page.route(origin + submitPath, (route) => {
    requests.push(route.request());
    return respond(route, ++posts);
  });
  return requests;
}

async function expectSubmissions(
  page: Page,
  origin: string,
  editor: Account,
  requests: Request[],
  attempts: number,
) {
  expect(requests.map((r) => [r.method(), r.url()])).toEqual(
    Array.from({ length: attempts }, () => [
      ["GET", origin + proofPath],
      ["POST", origin + submitPath],
    ]).flat(),
  );
  const stored = await ruleIntent(page, editor.id);
  expect(stored?.key).toBeTruthy();
  for (const request of requests) expectActor(request, editor);
  for (const post of requests.filter((r) => r.method() === "POST")) {
    expect(post.postDataJSON()).toEqual({});
    expect(post.headers()["x-csrf-token"]).toBe(csrf);
    expect(stored).toEqual({ key: post.headers()["idempotency-key"] });
  }
  await expect(success(page)).toHaveCount(0);
}

async function seedPoll(page: Page, editor: Account) {
  const saved = { key: randomUUID(), id: randomUUID() };
  await page.goto("/operations");
  await expect(page.getByRole("navigation")).toBeVisible();
  const keys = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) =>
      key.startsWith("holotes-rule-job:"),
    ),
  );
  expect(keys).toEqual([]);
  await page.evaluate(
    ({ user, saved }) =>
      localStorage.setItem("holotes-rule-job:" + user, JSON.stringify(saved)),
    { user: editor.id, saved },
  );
  return saved;
}

function expectPolls(
  polls: Request[],
  url: string,
  editor: Account,
  count: number,
) {
  expect(polls.map((r) => [r.method(), r.url()])).toEqual(
    Array.from({ length: count }, () => ["GET", url]),
  );
  for (const request of polls) expectActor(request, editor);
}

function job(id: string, status: "queued" | "running" | "succeeded") {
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

for (const [status, message] of [
  [408, "Результат постановки неизвестен"],
  [409, "Ключ запроса конфликтует"],
  [429, "Очередь заполнена"],
  [503, "Результат постановки неизвестен"],
] as const) {
  test(`POST HTTP ${status} retains the submitted key @case-jobs-post-${status} @phase-functional`, async ({
    page,
    editor,
    baseURL,
  }) => {
    const code = status === 409 ? "conflict" : "error";
    const requests = await routeSubmission(page, baseURL!, (route) =>
      route.fulfill({ status, json: { code } }),
    );
    await page.goto("/operations");
    await rules(page);
    expect(await ruleIntent(page, editor.id)).toBeNull();
    await apply(page).click();
    await expectRuleAlert(page, message);
    await expect(
      page.getByRole("button", { name: "Удалить локальную привязку" }),
    ).toHaveCount(status === 409 ? 1 : 0);
    await expectSubmissions(page, baseURL!, editor, requests, 1);
  });
}

for (const [status, message] of [
  [404, "Задача не найдена"],
  [429, "Очередь заполнена"],
  [503, "Не удалось получить состояние задачи"],
] as const) {
  test(`poll HTTP ${status} stops until refresh @case-jobs-poll-${status} @phase-functional`, async ({
    page,
    editor,
    baseURL,
  }) => {
    await page.clock.install();
    const saved = await seedPoll(page, editor);
    const storageKey = "holotes-rule-job:" + editor.id;
    const path = baseURL + jobPath(saved.id);
    const polls: Request[] = [];
    const release = deferred();
    await page.route(path, async (route) => {
      polls.push(route.request());
      if (polls.length === 2) await release.promise;
      return route.fulfill({ status, json: { code: "error" } });
    });
    await page.goto("/rules");
    const refresh = await expectStoppedPoll(page, message);
    const detach = page.getByRole("button", {
      name: "Удалить локальную привязку",
    });
    if (status === 404) await expect(detach).toBeVisible();
    else await expect(detach).toHaveCount(0);
    expect(polls).toHaveLength(1);
    await page.clock.fastForward(5000);
    expect(polls).toHaveLength(1);
    expect(await ruleIntent(page, editor.id)).toEqual(saved);
    // Hold the response until the UI leaves the stopped state.
    try {
      await Promise.all([page.waitForRequest(path), refresh.click()]);
      await expect(refresh).toHaveCount(0);
    } finally {
      release.resolve();
    }
    await expectStoppedPoll(page, message);
    expect(await ruleIntent(page, editor.id)).toEqual(saved);

    async function answerDetach(accept: boolean) {
      let type: string | undefined;
      page.once("dialog", async (dialog) => {
        type = dialog.type();
        if (accept) await dialog.accept();
        else await dialog.dismiss();
      });
      await detach.click();
      expect(type).toBe("confirm");
    }
    if (status === 404) {
      await expect(detach).toBeVisible();
      await answerDetach(false);
      expect(await ruleIntent(page, editor.id)).toEqual(saved);
      await expect(detach).toBeEnabled();
      await answerDetach(true);
      await expect(detach).toHaveCount(0);
      expect(
        await page.evaluate((key) => localStorage.getItem(key), storageKey),
      ).toBeNull();
    } else {
      await expect(detach).toHaveCount(0);
    }
    expectPolls(polls, path, editor, 2);
  });
}

for (const failure of ["locks", "storage"] as const) {
  test(`unavailable ${failure} prevents submission @case-jobs-unavailable-${failure} @phase-functional`, async ({
    page,
    editor,
  }) => {
    await page.addInitScript((mode) => {
      if (mode === "locks") {
        Object.defineProperty(navigator, "locks", { value: undefined });
      } else {
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith("holotes-rule-job:")) throw new Error("blocked");
          setItem.call(this, key, value);
        };
      }
    }, failure);
    await page.goto("/rules");
    await expect(apply(page)).toBeEnabled();
    expect(await ruleIntent(page, editor.id)).toBeNull();
    await apply(page).click();
    await expectRuleAlert(
      page,
      failure === "locks" ? "блокировку" : "Хранилище браузера недоступно",
    );
    expect(await ruleIntent(page, editor.id)).toBeNull();
    await expect(success(page)).toHaveCount(0);
    // Both CSRF and apply are outside this context's response allowlist.
  });
}

test("network failure and invalid POST payload preserve retry key @case-jobs-post-failure @phase-functional", async ({
  page,
  editor,
  baseURL,
}) => {
  const secondReply = deferred();
  const requests = await routeSubmission(
    page,
    baseURL!,
    async (route, attempt) => {
      if (attempt === 1) return route.abort("failed");
      await secondReply.promise;
      await route.fulfill({ status: 202, json: { id: "not-a-uuid" } });
    },
  );
  const message = "Результат постановки неизвестен";
  let first: Awaited<ReturnType<typeof ruleIntent>>;
  try {
    await page.goto("/rules");
    expect(await ruleIntent(page, editor.id)).toBeNull();
    await apply(page).click();
    await expectRuleAlert(page, message);
    await expectSubmissions(page, baseURL!, editor, requests, 1);
    first = await ruleIntent(page, editor.id);
    await apply(page).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    secondReply.resolve();
  }
  await expectRuleAlert(page, message);
  await expect(apply(page)).toBeEnabled();
  await expectSubmissions(page, baseURL!, editor, requests, 2);
  expect(await ruleIntent(page, editor.id)).toEqual(first);
});

for (const failure of ["invalid", "deadline"] as const) {
  test(`polling ${failure} stops until manual refresh @case-jobs-poll-${failure} @phase-functional`, async ({
    page,
    editor,
    baseURL,
  }) => {
    await page.clock.install();
    const saved = await seedPoll(page, editor);
    const url = baseURL + jobPath(saved.id);
    const polls: Request[] = [];
    const terminalJob = job(saved.id, "succeeded");
    await page.route(url, (route) => {
      polls.push(route.request());
      const json =
        polls.length !== 1
          ? terminalJob
          : failure === "invalid"
            ? { ...terminalJob, result: { ...terminalJob.result, checked: -1 } }
            : job(saved.id, "running");
      return route.fulfill({ json });
    });
    const finished = page.waitForEvent(
      "requestfinished",
      (r) => r.url() === url,
    );
    await rules(page);
    expect(await finished).toBe(polls[0]);
    if (failure === "invalid") {
      await expect(refresh(page)).toBeVisible();
      await page.clock.fastForward(5000);
    } else {
      await expect(page.getByText("Правила применяются.")).toBeVisible();
      await page.clock.fastForward("10:00");
    }
    await expect(refresh(page)).toBeVisible();
    await expect(success(page)).toHaveCount(0);
    expectPolls(polls, url, editor, 1);
    expect(await ruleIntent(page, editor.id)).toEqual(saved);
    await refresh(page).click();
    await expect(success(page)).toBeVisible();
    await expect(
      page.getByText("Проверено: 5; совпадений: 2; без совпадений: 3"),
    ).toBeVisible();
    expectPolls(polls, url, editor, 2);
    expect(await ruleIntent(page, editor.id)).toEqual(saved);
  });
}

for (const failure of ["timeout", "navigation-cancel"] as const) {
  const timeout = failure === "timeout";
  test(`poll abort on ${failure} @case-jobs-${timeout ? "poll-timeout" : failure} @phase-functional`, async ({
    page,
    editor,
    baseURL,
  }) => {
    const now = Date.now();
    await page.clock.install({ time: now });
    // Keep request timeouts from satisfying the navigation cancellation check.
    if (!timeout) await page.clock.pauseAt(now + 60_000);
    const saved = await seedPoll(page, editor);
    const url = baseURL + jobPath(saved.id);
    const first = deferred<Request>();
    const release = deferred();
    const lateHandled = deferred();
    const polls: Request[] = [];
    await page.route(url, async (route) => {
      const request = route.request();
      polls.push(request);
      if (polls.length !== 1)
        return route.fulfill({ json: job(saved.id, "succeeded") });
      first.resolve(request);
      await release.promise;
      try {
        await route.fulfill({
          json: job(saved.id, timeout ? "queued" : "succeeded"),
        });
      } catch {
        // The request may already be gone. The requestfailed assertion proves abort.
      } finally {
        lateHandled.resolve();
      }
    });
    try {
      await rules(page);
      const request = await first.promise;
      const cancelled = page.waitForEvent(
        "requestfailed",
        (r) => r === request,
      );
      if (timeout) {
        await page.clock.fastForward("00:10");
      } else {
        await page
          .getByRole("navigation")
          .getByRole("link", { name: "Операции" })
          .click();
        await expect(
          page.getByRole("heading", { name: "Операции", exact: true }),
        ).toBeVisible();
      }
      await cancelled;
      expectPolls(polls, url, editor, 1);
      await expect(success(page)).toHaveCount(0);
      if (timeout) {
        await expect(refresh(page)).toBeVisible();
        await refresh(page).click();
        await expect(success(page)).toBeVisible();
      }
      release.resolve();
      await lateHandled.promise;
      await expect(success(page)).toHaveCount(timeout ? 1 : 0);
      expectPolls(polls, url, editor, timeout ? 2 : 1);
      expect(await ruleIntent(page, editor.id)).toEqual(saved);
    } finally {
      release.resolve();
    }
  });
}

function observeRecheck(page: Page, origin: string) {
  const status = origin + "/api/v1/auth/status";
  const profile = origin + "/api/v1/profile";
  const events: string[] = [];
  const profiles: Response[] = [];
  page.on("request", (request) => {
    const url = request.url();
    if (url === status) events.push(request.method() + " status");
    if (url === profile) events.push(request.method() + " profile");
    if (
      url === origin + submitPath ||
      url.startsWith(origin + "/api/v1/rules/jobs/")
    )
      events.push(request.method() + " " + url);
  });
  page.on("response", (response) => {
    if (response.url() === profile) {
      events.push(response.status() + " profile");
      profiles.push(response);
    }
    if (
      response.status() === 403 &&
      response.url().startsWith(origin + "/api/v1/rules/")
    )
      events.push("403 " + response.url());
  });
  const profileLoad = ["GET status", "GET profile", "200 profile"];
  return {
    async expectInitial(editor: Account) {
      expect(events).toEqual(profileLoad);
      expect(await profiles[0]?.json()).toEqual(editor);
    },
    async expectAfterForbidden(
      url: string,
      editor: Account,
      method: "POST" | "GET",
    ) {
      expect(events).toEqual([
        ...profileLoad,
        method + " " + url,
        "403 " + url,
        ...profileLoad,
        ...(method === "GET" ? ["GET " + url] : []),
      ]);
      expect(await profiles[1]?.json()).toEqual(editor);
    },
  };
}

test("403 on submission requests a fresh profile and preserves the intent @case-jobs-submit-forbidden @phase-functional", async ({
  page,
  editor,
  baseURL,
}) => {
  const recheck = observeRecheck(page, baseURL!);
  const requests = await routeSubmission(page, baseURL!, (route) =>
    route.fulfill({ status: 403, json: { code: "forbidden" } }),
  );
  await page.goto("/rules");
  await expect(apply(page)).toBeEnabled();
  expect(await ruleIntent(page, editor.id)).toBeNull();
  await recheck.expectInitial(editor);
  const loaded = page.waitForResponse(
    (response) => response.url() === baseURL + "/api/v1/profile",
  );
  await apply(page).click();
  expect(await (await loaded).finished()).toBeNull();
  await expect(
    page.getByRole("button", { name: "Повторить постановку" }),
  ).toBeEnabled();
  await recheck.expectAfterForbidden(baseURL + submitPath, editor, "POST");
  await expectSubmissions(page, baseURL!, editor, requests, 1);
});

test("403 on polling triggers a profile recheck without displaying stale job data @case-jobs-poll-forbidden @phase-functional", async ({
  page,
  editor,
  baseURL,
}) => {
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  const recheck = observeRecheck(page, baseURL!);
  const saved = await seedPoll(page, editor);
  const url = baseURL + jobPath(saved.id);
  const polls: Request[] = [];
  await page.route(url, (route) => {
    polls.push(route.request());
    return polls.length === 1
      ? route.fulfill({ status: 403, json: { code: "forbidden" } })
      : route.fulfill({ json: job(saved.id, "queued") });
  });
  await recheck.expectInitial(editor);
  await page
    .getByRole("navigation")
    .getByRole("link", { name: "Правила" })
    .click();
  await expect(page.getByText("Задача ожидает выполнения.")).toBeVisible();
  await page.clock.fastForward(4999);
  await recheck.expectAfterForbidden(url, editor, "GET");
  expectPolls(polls, url, editor, 2);
  await expect(success(page)).toHaveCount(0);
  expect(await ruleIntent(page, editor.id)).toEqual(saved);
});
