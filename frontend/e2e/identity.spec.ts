// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { createHash } from "node:crypto";
import { join } from "node:path";
import { captureCi9Observation, expect, test } from "./scenario";
import type { Page, Response } from "@playwright/test";

const password = process.env.HOLOTES_E2E_PASSWORD;
if (!password) throw new Error("Missing ephemeral fixture password");
const fixturePassword: string = password;

async function login(
  page: Page,
  name = "e2e-admin",
  secret = fixturePassword,
  expectedStatus = 200,
) {
  await page.getByLabel("Логин", { exact: true }).fill(name);
  await page.getByLabel("Пароль", { exact: true }).fill(secret);
  const response = page.waitForResponse(
    (item) =>
      new URL(item.url()).pathname === "/api/v1/auth/login" &&
      item.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  expect((await response).status()).toBe(expectedStatus);
}

async function cleanupSession(page: Page) {
  const profile = await page.request.get("/api/v1/profile");
  if (profile.status() === 401) return;
  expect(profile.status()).toBe(200);
  const csrf = await page.request.get("/api/v1/auth/csrf");
  expect(csrf.status()).toBe(200);
  const proof = await csrf.json();
  const logout = await page.request.post("/api/v1/auth/logout", {
    headers: {
      origin: new URL(page.url()).origin,
      "x-csrf-token": proof.csrf_token,
    },
  });
  expect(logout.status()).toBe(204);
}

function browserProfile(response: Response) {
  return (
    response.request().method() === "GET" &&
    new URL(response.url()).pathname === "/api/v1/profile"
  );
}

async function adminSession(response: Response) {
  expect(response.status()).toBe(200);
  const profile = await response.json();
  expect(profile.login).toBe("e2e-admin");
  expect(
    typeof profile.current_session_id === "string" &&
      profile.current_session_id.trim().length > 0,
  ).toBe(true);
  return profile.current_session_id as string;
}

function barrier() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { waiting, release };
}

async function logoutDuringFocus(page: Page, stage: "csrf" | "logout") {
  await page.goto("/operations");
  await login(page);
  const nav = page.getByRole("navigation");
  await expect(nav).toBeVisible();
  const peer = await page.context().newPage();
  await peer.goto("/operations");
  await expect(peer.getByRole("navigation")).toBeVisible();
  const signals = await peer.evaluateHandle(() => {
    const events: string[] = [];
    window.addEventListener("storage", (event) => {
      if (event.key === "holotes-auth-changed") events.push(event.key);
    });
    return events;
  });
  let posts = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/auth/logout"))
      posts++;
  });
  const gate = barrier();
  let status: number | undefined;
  await page.route(
    `**/api/v1/auth/${stage}`,
    async (route) => {
      const response = await route.fetch();
      status = response.status();
      await gate.waiting;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  try {
    const original = await nav.evaluateHandle((node) => node);
    await page.getByRole("button", { name: "Выйти", exact: true }).click();
    await expect.poll(() => status).toBe(stage === "csrf" ? 200 : 204);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect
      .poll(() => original.evaluate((node) => node.isConnected))
      .toBe(false);
  } finally {
    gate.release();
  }
  await expect.poll(() => posts).toBe(1);
  await expect(page.getByLabel("Логин", { exact: true })).toBeVisible();
  expect((await page.request.get("/api/v1/profile")).status()).toBe(401);
  await expect.poll(() => signals.evaluate((events) => events.length)).toBe(1);
  await expect(peer.getByLabel("Логин", { exact: true })).toBeVisible();
  expect(posts).toBe(1);
  expect(await signals.evaluate((events) => events.length)).toBe(1);
}

test("focus during logout CSRF preserves the exit @case-identity-logout-csrf @phase-functional", async ({
  page,
}) => {
  await logoutDuringFocus(page, "csrf");
});

test("focus before logout 204 delivery still informs the peer @case-identity-logout-204 @phase-functional", async ({
  page,
}) => {
  await logoutDuringFocus(page, "logout");
});

const rotationLogin = "identity-sessions";

async function sessionId(page: Page) {
  const response = await page.request.get("/api/v1/profile");
  expect(response.status()).toBe(200);
  const profile = await response.json();
  expect(profile.login).toBe(rotationLogin);
  const id: unknown = profile.current_session_id;
  if (typeof id !== "string" || !id.trim())
    throw new Error("Missing session ID");
  return id;
}

async function startSession(page: Page) {
  await page.goto("/operations");
  await login(page, rotationLogin);
  await expect(page.getByRole("navigation")).toBeVisible();
  return sessionId(page);
}

async function leaveSettings(page: Page) {
  await page.getByRole("link", { name: "Операции", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Операции", exact: true }),
  ).toBeVisible();
}

async function openSettings(page: Page) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (item) =>
        item.request().method() === "GET" &&
        new URL(item.url()).pathname === "/api/v1/sessions",
    ),
    page.getByRole("link", { name: "Настройки" }).click(),
  ]);
  expect(await response.finished()).toBeNull();
  return response;
}

async function rotatePassword(page: Page, initial: string) {
  const next = fixturePassword + "-new";
  await page.getByLabel("Текущий пароль").fill(fixturePassword);
  await page.getByLabel("Новый пароль", { exact: true }).fill(next);
  await page.getByLabel("Повторите пароль").fill(next);
  const submit = page.getByRole("button", { name: "Сменить пароль" });
  const [changed, profile] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/v1/profile/password"),
    ),
    page.waitForResponse(browserProfile),
    submit.click(),
  ]);
  expect(changed.status()).toBe(204);
  expect(profile.status()).toBe(200);
  await expect(page.getByText("Пароль изменён", { exact: true })).toBeVisible();
  await expect(submit).toBeEnabled();
  const current = await sessionId(page);
  expect(current).not.toBe(initial);
  expect(await profile.json()).toMatchObject({
    login: rotationLogin,
    current_session_id: current,
  });
  const sessions = await page.request.get("/api/v1/sessions");
  expect(sessions.status()).toBe(200);
  expect(await sessions.json()).toMatchObject([{ id: current, current: true }]);
  return current;
}

async function watchWindow(page: Page) {
  const events = await page.evaluateHandle(() => {
    const seen: string[] = [];
    for (const type of ["focus", "storage"])
      window.addEventListener(type, () => seen.push(type));
    return seen;
  });
  // A new document destroys the handle. Focus/storage can silently repair A → B.
  return async () => expect(await events.evaluate((seen) => seen)).toEqual([]);
}

async function revisitAfterRotation(page: Page, unauthorized: boolean) {
  const initial = await startSession(page);
  expect((await openSettings(page)).status()).toBe(200);
  const unchanged = await watchWindow(page);
  const current = await rotatePassword(page, initial);
  await leaveSettings(page);
  if (unauthorized) {
    await page.route(
      "**/api/v1/sessions",
      (route) => route.fulfill({ status: 401, json: { code: "session" } }),
      { times: 1 },
    );
  }
  const response = await openSettings(page);
  await unchanged();
  if (unauthorized) {
    expect(response.status()).toBe(401);
    await expect(page.getByLabel("Логин", { exact: true })).toBeVisible();
    await expect(page.getByRole("navigation")).toHaveCount(0);
    await expect(page.getByLabel("Текущий пароль")).toHaveCount(0);
  } else {
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject([
      { id: current, current: true },
    ]);
    await expect(page.getByText("1 активный сеанс")).toBeVisible();
    await expect(page.locator("tbody tr")).toHaveCount(1);
    await expect(
      page.getByRole("cell", { name: "Текущий сеанс" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Отозвать" })).toHaveCount(0);
  }
  await unchanged();
}

test("settings show the rotated session after SPA navigation @case-identity-password-list @phase-functional", async ({
  page,
}) => {
  await revisitAfterRotation(page, false);
});

test("current 401 after password rotation closes access @case-identity-password-current @phase-functional", async ({
  page,
}) => {
  await revisitAfterRotation(page, true);
});

test("late DELETE 401 cannot close the rotated session @case-identity-password-stale @phase-functional", async ({
  page,
  browser,
  baseURL,
}) => {
  const device = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  const gate = barrier();
  try {
    const target = await startSession(await device.newPage());
    const initial = await startSession(page);
    expect(target).not.toBe(initial);
    const sessions = await openSettings(page);
    expect(sessions.status()).toBe(200);
    expect(await sessions.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: initial, current: true }),
        expect.objectContaining({ id: target, current: false }),
      ]),
    );
    const unchanged = await watchWindow(page);
    const path = `/api/v1/sessions/${target}`;
    let entered = false;
    await page.route(
      `**${path}`,
      async (route) => {
        entered = route.request().method() === "DELETE";
        await gate.waiting;
        await route.fulfill({ status: 401, json: { code: "session" } });
      },
      { times: 1 },
    );
    await page.getByRole("button", { name: "Отозвать" }).click();
    await expect.poll(() => entered).toBe(true);
    // Remount the form while the previous Profile is still awaiting DELETE.
    await leaveSettings(page);
    expect((await openSettings(page)).status()).toBe(200);
    const current = await rotatePassword(page, initial);
    const late = page.waitForResponse((response) =>
      response.url().endsWith(path),
    );
    gate.release();
    const response = await late;
    expect(response.status()).toBe(401);
    expect(await response.finished()).toBeNull();
    expect(await sessionId(page)).toBe(current);
    await unchanged();
    await expect(page.getByRole("navigation")).toBeVisible();
    await expect(page.locator(".account")).toContainText(rotationLogin);
    await expect(page.getByLabel("Логин", { exact: true })).toHaveCount(0);
  } finally {
    gate.release();
    await device.close();
  }
});

type RotationTrigger = "focus" | "storage";

async function triggerCheck(page: Page, trigger: RotationTrigger) {
  await page.evaluate((type) => {
    window.dispatchEvent(
      type === "focus"
        ? new Event("focus")
        : new StorageEvent("storage", { key: "holotes-auth-changed" }),
    );
  }, trigger);
}

async function submitRotation(page: Page) {
  await page.getByLabel("Текущий пароль").fill(fixturePassword);
  const next = fixturePassword + "-new";
  await page.getByLabel("Новый пароль", { exact: true }).fill(next);
  await page.getByLabel("Повторите пароль").fill(next);
  await page.getByRole("button", { name: "Сменить пароль" }).click();
}

// Buffer exactly one GET before returning its JSON to the application.
// Even aborting fetch cannot discard a body already read by the browser.
async function holdProfile(page: Page) {
  return page.evaluateHandle(() => {
    const original = window.fetch;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let buffered = false;
    let consumed = false;
    window.fetch = async (input, init) => {
      if (input !== "/api/v1/profile" || (init?.method ?? "GET") !== "GET")
        return original(input, init);
      window.fetch = original;
      const response = await original(input, init);
      const body = await response.json();
      response.json = async () => {
        buffered = true;
        await gate;
        consumed = true;
        return body;
      };
      return response;
    };
    return { release, buffered: () => buffered, consumed: () => consumed };
  });
}

function passwordResponse(page: Page) {
  return page.waitForResponse(
    (item) =>
      item.request().method() === "POST" &&
      item.url().endsWith("/api/v1/profile/password"),
  );
}

async function checkSessionList(page: Page, id: string) {
  const response = await page.request.get("/api/v1/sessions");
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject([{ id, current: true }]);
  await expect(page.getByText("1 активный сеанс")).toBeVisible();
  await expect(page.getByRole("cell", { name: "Текущий сеанс" })).toBeVisible();
}

// Model only client state. A successful sessions response must not repair
// a stale render by independently reporting a second 401.
async function deniedBeforeProfile(
  page: Page,
  trigger: RotationTrigger,
  replace: boolean,
) {
  const post = barrier();
  let session = "A";
  let posts = 0;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    switch (path) {
      case "/api/v1/auth/status":
        return route.fulfill({ json: { initialized: true } });
      case "/api/v1/auth/csrf":
        return route.fulfill({ json: { csrf_token: "fixture" } });
      case "/api/v1/profile":
        return route.fulfill({
          json: {
            id: session,
            login: `fixture-${session}`,
            current_session_id: session,
            company_name: "Fixture",
            role: "viewer",
            locale: "ru",
            permissions: ["manage_profile"],
          },
        });
      case "/api/v1/sessions":
        return route.fulfill({
          json: [
            { id: session, current: true, last_seen_at: 1, expires_at: 2 },
          ],
        });
      case "/api/v1/profile/password":
        expect(route.request().method()).toBe("POST");
        posts++;
        await post.waiting;
        return route.fulfill({ status: 401, json: { code: "session" } });
      default:
        return route.abort();
    }
  });
  await page.goto("/settings");
  const account = page.locator(".account");
  const current = page.getByRole("cell", { name: "Текущий сеанс" });
  await expect(account).toContainText("fixture-A");
  await expect(current).toBeVisible();
  const state = await page.evaluateHandle(() => {
    const events: string[] = [];
    for (const type of ["focus", "storage"])
      window.addEventListener(type, () => events.push(type));
    let denied = false;
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      if (input === "/api/v1/profile/password" && response.status === 401) {
        const json = response.json.bind(response);
        response.json = async () => {
          const body = await json();
          // Let request(), write() and changePassword() drain their microtasks.
          requestAnimationFrame(() => {
            denied = true;
          });
          return body;
        };
      }
      return response;
    };
    return { events, denied: () => denied };
  });
  const held = await holdProfile(page);
  try {
    await submitRotation(page);
    await expect.poll(() => posts).toBe(1);
    const [profile] = await Promise.all([
      page.waitForResponse(browserProfile),
      triggerCheck(page, trigger),
    ]);
    expect(await profile.json()).toMatchObject({ current_session_id: "A" });
    await expect.poll(() => held.evaluate((g) => g.buffered())).toBe(true);
    const nav = page.getByRole("navigation");
    await expect(nav).toHaveCount(0);
    const restored = await page.evaluateHandle(() => {
      let seen = false;
      const observer = new MutationObserver(() => {
        if (
          document.querySelector(".account")?.textContent?.includes("fixture-A")
        )
          seen = true;
      });
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      return () => {
        observer.disconnect();
        return seen;
      };
    });
    if (replace) {
      session = "C";
      await triggerCheck(page, trigger);
      await expect(account).toContainText("fixture-C");
      await expect(current).toBeVisible();
    }
    const response = passwordResponse(page);
    post.release();
    expect((await response).status()).toBe(401);
    await expect.poll(() => state.evaluate((s) => s.denied())).toBe(true);
    expect(await held.evaluate((g) => g.consumed())).toBe(false);
    await held.evaluate((g) => g.release());
    await expect.poll(() => held.evaluate((g) => g.consumed())).toBe(true);
    const login = page.getByLabel("Логин", { exact: true });
    await expect(login.or(nav)).toBeVisible();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    expect(await state.evaluate((s) => s.events)).toEqual(
      replace ? [trigger, trigger] : [trigger],
    );
    expect(posts).toBe(1);
    expect(
      await restored.evaluate((seen) => seen()),
      "late GET A restored the rejected profile",
    ).toBe(false);
    if (replace) {
      await expect(account).toContainText("fixture-C");
      await expect(login).toHaveCount(0);
    } else {
      await expect(account).toHaveCount(0);
      await expect(nav).toHaveCount(0);
      await expect(login).toBeVisible();
    }
  } finally {
    post.release();
    await held.evaluate((g) => g.release());
  }
}

for (const trigger of ["focus", "storage"] as const) {
  for (const target of ["login", "replacement"] as const) {
    test(`password 401 before delayed ${trigger} profile preserves ${target} @case-identity-recheck-${trigger}-${target} @phase-functional`, async ({
      page,
    }) => {
      await deniedBeforeProfile(page, trigger, target === "replacement");
    });
  }

  test(`late profile A after rotation during ${trigger} cannot reactivate A @case-identity-rotate-${trigger}-late @phase-functional`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const device = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: true,
    });
    const revoke = barrier();
    const post = barrier();
    try {
      const target = await startSession(await device.newPage());
      const a = await startSession(page);
      expect(target).not.toBe(a);
      expect((await openSettings(page)).status()).toBe(200);
      const path = `/api/v1/sessions/${target}`;
      let deleting = false;
      await page.route(`**${path}`, async (route) => {
        deleting = route.request().method() === "DELETE";
        await revoke.waiting;
        await route.fulfill({ status: 401, json: { code: "session" } });
      });
      await page.getByRole("button", { name: "Отозвать" }).click();
      await expect.poll(() => deleting).toBe(true);
      await leaveSettings(page);
      expect((await openSettings(page)).status()).toBe(200);
      let pending = false;
      await page.route("**/api/v1/profile/password", async (route) => {
        pending = route.request().method() === "POST";
        await post.waiting;
        await route.continue();
      });
      await submitRotation(page);
      await expect.poll(() => pending).toBe(true);
      const held = await holdProfile(page);
      try {
        const [profile] = await Promise.all([
          page.waitForResponse(browserProfile),
          triggerCheck(page, trigger),
        ]);
        expect(profile.status()).toBe(200);
        expect(await profile.json()).toMatchObject({
          login: rotationLogin,
          current_session_id: a,
        });
        await expect.poll(() => held.evaluate((g) => g.buffered())).toBe(true);
        await expect(page.getByRole("navigation")).toHaveCount(0);
        const changed = passwordResponse(page);
        post.release();
        const response = await changed;
        expect(response.status()).toBe(204);
        expect(await response.finished()).toBeNull();
        const b = await sessionId(page);
        expect(b).not.toBe(a);
        await held.evaluate((g) => g.release());
        await expect.poll(() => held.evaluate((g) => g.consumed())).toBe(true);
        await checkSessionList(page, b);
        // Only a restored A will accept this old DELETE failure.
        const late = page.waitForResponse((item) => item.url().endsWith(path));
        revoke.release();
        const denied = await late;
        expect(denied.status()).toBe(401);
        expect(await denied.finished()).toBeNull();
        expect(await sessionId(page)).toBe(b);
        await expect(page.getByRole("navigation")).toBeVisible();
        await expect(page.locator(".account")).toContainText(rotationLogin);
        await expect(page.getByLabel("Логин", { exact: true })).toHaveCount(0);
      } finally {
        await held.evaluate((g) => g.release());
      }
    } finally {
      post.release();
      revoke.release();
      await device.close();
    }
  });

  test(`password POST 401 after ${trigger} confirms A closes access @case-identity-rotate-${trigger}-denied @phase-functional`, async ({
    page,
  }) => {
    const a = await startSession(page);
    expect((await openSettings(page)).status()).toBe(200);
    const post = barrier();
    let pending = false;
    await page.route("**/api/v1/profile/password", async (route) => {
      pending = route.request().method() === "POST";
      await post.waiting;
      await route.fulfill({ status: 401, json: { code: "session" } });
    });
    try {
      await submitRotation(page);
      await expect.poll(() => pending).toBe(true);
      const [profile, list] = await Promise.all([
        page.waitForResponse(browserProfile),
        page.waitForResponse("**/api/v1/sessions"),
        triggerCheck(page, trigger),
      ]);
      expect(profile.status()).toBe(200);
      expect(await profile.json()).toMatchObject({
        login: rotationLogin,
        current_session_id: a,
      });
      expect(await list.json()).toMatchObject([{ id: a, current: true }]);
      await checkSessionList(page, a);
      const changed = passwordResponse(page);
      post.release();
      const response = await changed;
      expect(response.status()).toBe(401);
      expect(await response.finished()).toBeNull();
      await expect(page.getByLabel("Логин", { exact: true })).toBeVisible();
      await expect(page.getByRole("navigation")).toHaveCount(0);
      await expect(page.getByLabel("Текущий пароль")).toHaveCount(0);
    } finally {
      post.release();
    }
  });

  for (const result of ["new", "error"] as const) {
    test(`confirmed C survives late rotation GET ${result} after ${trigger} @case-identity-rotate-${trigger}-${result} @phase-functional`, async ({
      page,
    }) => {
      const a = await startSession(page);
      expect((await openSettings(page)).status()).toBe(200);
      if (result === "error") {
        await page.route(
          "**/api/v1/profile",
          (route) => route.fulfill({ status: 401, json: { code: "session" } }),
          { times: 1 },
        );
      }
      const held = await holdProfile(page);
      try {
        const [changed, profile] = await Promise.all([
          passwordResponse(page),
          page.waitForResponse(browserProfile),
          submitRotation(page),
        ]);
        expect(changed.status()).toBe(204);
        const b = await sessionId(page);
        expect(b).not.toBe(a);
        expect(profile.status()).toBe(result === "new" ? 200 : 401);
        if (result === "new")
          expect(await profile.json()).toMatchObject({
            login: rotationLogin,
            current_session_id: b,
          });
        await expect.poll(() => held.evaluate((g) => g.buffered())).toBe(true);

        // Replace the cookie without triggering an extra window event.
        const csrf = await page.request.get("/api/v1/auth/csrf");
        expect(csrf.status()).toBe(200);
        const signedIn = await page.request.post("/api/v1/auth/login", {
          headers: {
            origin: new URL(page.url()).origin,
            "x-csrf-token": (await csrf.json()).csrf_token,
          },
          data: { login: "e2e-admin", password: fixturePassword },
        });
        expect(signedIn.status()).toBe(200);
        const [confirmed] = await Promise.all([
          page.waitForResponse(browserProfile),
          triggerCheck(page, trigger),
        ]);
        const c = await adminSession(confirmed);
        expect([a, b]).not.toContain(c);
        await expect(page.locator(".account")).toContainText("e2e-admin");
        await expect(
          page.getByRole("cell", { name: "Текущий сеанс" }),
        ).toBeVisible();
        await held.evaluate((g) => g.release());
        await expect.poll(() => held.evaluate((g) => g.consumed())).toBe(true);
        const current = await page.request.get("/api/v1/profile");
        expect(current.status()).toBe(200);
        expect(await current.json()).toMatchObject({
          login: "e2e-admin",
          current_session_id: c,
        });
        await leaveSettings(page);
        const list = await openSettings(page);
        expect(list.status()).toBe(200);
        expect(await list.json()).toContainEqual(
          expect.objectContaining({ id: c, current: true }),
        );
        await expect(
          page.getByRole("cell", { name: "Текущий сеанс" }),
        ).toBeVisible();
        await expect(page.locator(".account")).toContainText("e2e-admin");
        await expect(page.getByLabel("Логин", { exact: true })).toHaveCount(0);
      } finally {
        await held.evaluate((g) => g.release());
      }
    });
  }
}

async function revokeDuringChange(
  page: Page,
  device: Page,
  variant: "focus" | "stale" | "current",
) {
  const name = variant === "stale" ? "identity-race-old" : "identity-sessions";
  for (const tab of [page, device]) {
    await tab.goto("/operations");
    await login(tab, name);
    await expect(tab.getByRole("navigation")).toBeVisible();
  }
  const profile = async (tab: Page) => {
    const response = await tab.request.get("/api/v1/profile");
    expect(response.status()).toBe(200);
    return response.json();
  };
  const initial = await profile(page);
  const target = await profile(device);
  expect(initial.login).toBe(name);
  expect(target.login).toBe(name);
  expect(initial.current_session_id).not.toBe(target.current_session_id);
  await page.getByRole("link", { name: "Настройки" }).click();
  const two = page.getByText("2 активных сеанса");
  await expect(two).toBeVisible();
  const path = `/api/v1/sessions/${target.current_session_id}`;
  const gate = barrier();
  let entered = false;
  await page.route(
    `**${path}`,
    async (route) => {
      expect(route.request().method()).toBe("DELETE");
      entered = true;
      await gate.waiting;
      if (variant === "focus") await route.continue();
      else await route.fulfill({ status: 401, json: { code: "session" } });
    },
    { times: 1 },
  );
  const result = page.waitForResponse(
    (response) => new URL(response.url()).pathname === path,
  );
  const loginField = page.getByLabel("Логин", { exact: true });
  const account = page.locator(".account");
  let replacement: string | undefined;
  try {
    await page.getByRole("button", { name: "Отозвать" }).click();
    await expect.poll(() => entered).toBe(true);
    if (variant === "focus") {
      const refreshed = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/v1/sessions") &&
          response.request().method() === "GET",
      );
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const response = await refreshed;
      expect(response.status()).toBe(200);
      expect(await response.json()).toHaveLength(2);
      await expect(two).toBeVisible();
    } else if (variant === "stale") {
      const peer = await page.context().newPage();
      await peer.goto("/operations");
      await peer.getByRole("button", { name: "Выйти", exact: true }).click();
      await expect(loginField).toBeVisible();
      await login(peer, "identity-race-new");
      await expect(account).toContainText("identity-race-new");
      const next = await profile(page);
      expect(next.login).toBe("identity-race-new");
      replacement = next.current_session_id;
      expect(replacement).toBeTruthy();
      expect(replacement).not.toBe(initial.current_session_id);
    }
  } finally {
    gate.release();
  }
  const response = await result;
  expect(response.status()).toBe(variant === "focus" ? 204 : 401);
  expect(await response.finished()).toBeNull();
  if (variant === "focus") {
    const remaining = await page.request.get("/api/v1/sessions");
    expect(remaining.status()).toBe(200);
    expect(await remaining.json()).toMatchObject([
      { id: initial.current_session_id, current: true },
    ]);
    await expect(page.getByText("1 активный сеанс")).toBeVisible();
    await expect(page.getByRole("button", { name: "Отозвать" })).toHaveCount(0);
  } else if (variant === "current") {
    await expect(loginField).toBeVisible();
    await expect(page.getByRole("navigation")).toHaveCount(0);

    // The synthetic 401 left the server session intact. Repeat with a
    // successful profile already buffered when the rejection arrives.
    await page.reload();
    await expect(two).toBeVisible();
    const held = await holdProfile(page);
    const denied = barrier();
    await page.route(
      `**${path}`,
      async (route) => {
        await denied.waiting;
        await route.fulfill({ status: 401, json: { code: "session" } });
      },
      { times: 1 },
    );
    const revoke = page.getByRole("button", {
      name: "Отозвать",
      includeHidden: true,
    });
    try {
      const request = page.waitForRequest(`**${path}`);
      await revoke.click();
      const deletion = await request;
      expect(deletion.method()).toBe("DELETE");
      await expect(revoke).toBeDisabled();
      const refreshed = page.waitForResponse(browserProfile);
      await triggerCheck(page, "focus");
      const buffered = await refreshed;
      expect(buffered.status()).toBe(200);
      expect(
        (await buffered.json()).current_session_id ===
          initial.current_session_id,
      ).toBe(true);
      await expect.poll(() => held.evaluate((g) => g.buffered())).toBe(true);
      denied.release();
      expect((await deletion.response())?.status()).toBe(401);
      // useTask clears busy only after processing the failed DELETE.
      await expect(revoke).toBeEnabled();
    } finally {
      denied.release();
      await held.evaluate((g) => g.release());
    }
    await expect.poll(() => held.evaluate((g) => g.consumed())).toBe(true);
    await expect(loginField).toBeVisible();
    await expect(page.getByRole("navigation")).toHaveCount(0);
  } else {
    expect((await profile(page)).current_session_id).toBe(replacement);
    await expect(page.getByRole("navigation")).toBeVisible();
    await expect(account).toContainText("identity-race-new");
    await expect(loginField).toHaveCount(0);
  }
}

test("session revocation with focus during DELETE @case-identity-revoke-focus @phase-functional", async ({
  page,
  browser,
  baseURL,
}) => {
  const device = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    await revokeDuringChange(page, await device.newPage(), "focus");
  } finally {
    await device.close();
  }
});

test("session revocation with stale 401 @case-identity-revoke-stale @phase-functional", async ({
  page,
  browser,
  baseURL,
}) => {
  const device = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    await revokeDuringChange(page, await device.newPage(), "stale");
  } finally {
    await device.close();
  }
});

test("session revocation with current 401 @case-identity-revoke-current @phase-functional", async ({
  page,
  browser,
  baseURL,
}) => {
  const device = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
  try {
    await revokeDuringChange(page, await device.newPage(), "current");
  } finally {
    await device.close();
  }
});

async function focusBeforeSubmit(
  page: Page,
  variant: "login" | "both" | "pending",
) {
  await page.goto("/operations");
  const username = page.getByLabel("Логин", { exact: true });
  const passwordInput = page.getByLabel("Пароль", { exact: true });
  await expect(username).toBeVisible();
  const original = await username.evaluateHandle((input) => ({
    input,
    secret: input.closest("form")?.querySelector("input[name=password]"),
  }));
  await username.fill("e2e-admin");
  if (variant !== "login") await passwordInput.fill(fixturePassword);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let status: number | undefined;
  let delivered = false;
  await page.route(
    "**/api/v1/profile",
    async (route) => {
      const response = await route.fetch();
      status = response.status();
      await gate;
      await route.fulfill({ response });
      delivered = true;
    },
    { times: 1 },
  );
  try {
    const request = page.waitForRequest(
      (item) =>
        item.method() === "GET" &&
        new URL(item.url()).pathname === "/api/v1/profile",
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const focus = await request;
    await expect.poll(() => status).toBe(401);
    if (variant !== "pending") {
      release();
      const response = await focus.response();
      expect(response?.status()).toBe(401);
      await response?.finished();
      await expect(username).toBeVisible();
    }
    const preserved = await original.evaluate(
      ({ input, secret }, expected) =>
        input instanceof HTMLInputElement &&
        input.isConnected &&
        input === document.querySelector("input[name=login]") &&
        input.value === "e2e-admin" &&
        secret instanceof HTMLInputElement &&
        secret.isConnected &&
        secret === document.querySelector("input[name=password]") &&
        secret.value === expected,
      variant === "login" ? "" : fixturePassword,
    );
    expect(
      preserved,
      "focus must preserve the original login inputs and values before submit",
    ).toBe(true);
    if (variant === "login") await passwordInput.fill(fixturePassword);

    let posts = 0;
    page.on("request", (item) => {
      if (
        item.method() === "POST" &&
        new URL(item.url()).pathname === "/api/v1/auth/login"
      )
        posts++;
    });
    let loggedIn = false;
    const loginResponse = page.waitForResponse((response) => {
      if (
        response.request().method() !== "POST" ||
        new URL(response.url()).pathname !== "/api/v1/auth/login"
      )
        return false;
      loggedIn = response.status() === 200;
      return true;
    });
    const profile = page.waitForResponse(
      (response) =>
        loggedIn && browserProfile(response) && response.request() !== focus,
    );
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    expect((await loginResponse).status()).toBe(200);
    await adminSession(await profile);
    const nav = page.getByRole("navigation");
    await expect(nav).toBeVisible();
    if (variant === "pending") {
      release();
      await expect.poll(() => delivered || !!focus.failure()).toBe(true);
      const late = await focus.response();
      if (late) {
        expect(late.status()).toBe(401);
        await late.finished();
      } else expect(!!focus.failure()).toBe(true);
      await expect(nav).toBeVisible();
      await expect(page.locator(".account")).toHaveText(
        /^e2e-admin\s*Администратор$/,
      );
    }
    expect(posts).toBe(1);
  } finally {
    release();
    await original.dispose();
  }
}

test("focus preserves login before submit and discovers another tab's session @case-identity-presubmit-focus @phase-functional", async ({
  context,
}) => {
  for (const variant of ["login", "both", "pending"] as const) {
    await test.step(variant, async () => {
      const page = await context.newPage();
      try {
        await focusBeforeSubmit(page, variant);
        await cleanupSession(page);
      } finally {
        await page.close();
      }
    });
  }
  const page = await context.newPage();
  try {
    await page.addInitScript(() => {
      if (window !== window.top) return;
      window.addEventListener("storage", (event) => {
        if (event.key !== "holotes-auth-changed") return;
        event.stopImmediatePropagation();
        document.documentElement.dataset.authChangeSeen = "true";
      });
      const controlled = new Event("focus");
      window.addEventListener("focus", (event) => {
        if (event.target === window && event !== controlled)
          event.stopImmediatePropagation();
      });
      window.addEventListener(
        "test-focus",
        () => window.dispatchEvent(controlled),
        { once: true },
      );
    });
    const startup = page.waitForResponse(browserProfile);
    await page.goto("/operations");
    expect((await startup).status()).toBe(401);
    const username = page.getByLabel("Логин", { exact: true });
    await expect(username).toBeVisible();
    const checks: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        request.method() === "GET" &&
        ["/api/v1/auth/status", "/api/v1/profile"].includes(path)
      )
        checks.push(path);
    });

    async function nextSession(tab: Page, ready = () => true) {
      const request = await tab.waitForRequest(
        (item) =>
          ready() &&
          item.method() === "GET" &&
          new URL(item.url()).pathname === "/api/v1/profile",
      );
      const response = await request.response();
      if (!response) throw new Error("Profile request failed");
      return adminSession(response);
    }

    const other = await context.newPage();
    await other.goto("/operations");
    await expect(other.getByLabel("Логин", { exact: true })).toBeVisible();
    let loggedIn = false;
    other.on("response", (response) => {
      if (
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/v1/auth/login" &&
        response.status() === 200
      )
        loggedIn = true;
    });
    const [session] = await Promise.all([
      nextSession(other, () => loggedIn),
      login(other),
    ]);
    await expect(other.getByRole("navigation")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute(
      "data-auth-change-seen",
      "true",
    );
    await expect(username).toBeVisible();
    expect(checks).toEqual([]);
    const [discovered] = await Promise.all([
      nextSession(page),
      page.evaluate(() => window.dispatchEvent(new Event("test-focus"))),
    ]);
    expect(discovered === session).toBe(true);
    await expect(page.getByRole("navigation")).toBeVisible();
    await expect(page.locator(".account")).toHaveText(
      /^e2e-admin\s*Администратор$/,
    );
    await expect(username).toHaveCount(0);
  } finally {
    await page.close();
  }
});

for (const valid of [true, false]) {
  test(`focus during ${valid ? "successful" : "failed"} login @case-identity-focus-${valid ? "success" : "failure"} @phase-functional`, async ({
    page,
  }) => {
    await page.goto("/operations");
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    await page.route(
      "**/api/v1/auth/login",
      async (route) => {
        const response = await route.fetch();
        reached();
        await gate;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await page.getByLabel("Логин", { exact: true }).fill("e2e-admin");
    await page
      .getByLabel("Пароль", { exact: true })
      .fill(valid ? fixturePassword : "invalid-e2e-password");
    const response = page.waitForResponse(
      (item) =>
        new URL(item.url()).pathname === "/api/v1/auth/login" &&
        item.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    await waiting;
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    release();
    expect((await response).status()).toBe(valid ? 200 : 401);
    if (valid) {
      await expect(page.getByRole("navigation")).toBeVisible();
      expect((await page.request.get("/api/v1/profile")).status()).toBe(200);
      await expect(page).toHaveURL(/\/operations$/);
    } else {
      await expect(page.getByLabel("Логин", { exact: true })).toBeVisible();
      expect((await page.request.get("/api/v1/profile")).status()).toBe(401);
    }
  });
}

test("focus waits for the profile after a successful login @case-identity-profile-focus @phase-functional", async ({
  page,
}) => {
  await page.goto("/operations");
  await expect(page.getByLabel("Логин", { exact: true })).toBeVisible();
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let profileRequests = 0;
  await page.route("**/api/v1/profile", async (route) => {
    profileRequests += 1;
    if (profileRequests !== 1) return route.continue();
    const response = await route.fetch();
    reached();
    await gate;
    await route.fulfill({ response });
  });
  await page.getByLabel("Логин", { exact: true }).fill("e2e-admin");
  await page.getByLabel("Пароль", { exact: true }).fill(fixturePassword);
  const loginResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/auth/login" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  expect((await loginResponse).status()).toBe(200);
  await waiting;
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
  });
  expect(profileRequests).toBe(1);
  release();
  await expect(page.getByRole("navigation")).toBeVisible();
  await expect.poll(() => profileRequests).toBe(2);
  const profile = await page.request.get("/api/v1/profile");
  expect(profile.status()).toBe(200);
  expect((await profile.json()).current_session_id).toBeTruthy();
  await expect(page).toHaveURL(/\/operations$/);
});

test("another tab replaces the session while an old login profile is delayed @case-identity-replaced-session @phase-functional", async ({
  page,
  context,
}) => {
  let failed = false;
  try {
    await page.goto("/operations");
    await expect(page.getByLabel("Логин", { exact: true })).toBeVisible();
    await page.evaluate(() => {
      const state = {
        armed: true,
        reached: false,
        released: false,
        oldSession: "",
        release: () => {},
      };
      Object.assign(window, { __loginRace: state });
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (
          state.armed &&
          typeof input === "string" &&
          input.endsWith("/api/v1/profile")
        ) {
          state.armed = false;
          // Simulate a response that has already arrived even if the caller aborts.
          const response = await original(input, {
            ...init,
            signal: undefined,
          });
          const profile = await response.clone().json();
          state.oldSession = profile.current_session_id;
          state.reached = true;
          await new Promise<void>((resolve) => {
            state.release = resolve;
          });
          state.released = true;
          return response;
        }
        return original(input, init);
      };
    });
    const firstLogin = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/auth/login" &&
        response.request().method() === "POST",
    );
    await page.getByLabel("Логин", { exact: true }).fill("identity-race-old");
    await page.getByLabel("Пароль", { exact: true }).fill(fixturePassword);
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    expect((await firstLogin).status()).toBe(200);
    const raceState = () =>
      page.evaluate(
        () =>
          (
            window as unknown as {
              __loginRace: {
                reached: boolean;
                released: boolean;
                oldSession: string;
              };
            }
          ).__loginRace,
      );
    await expect.poll(async () => (await raceState()).reached).toBe(true);
    const previousSession = (await raceState()).oldSession;
    expect(previousSession).toBeTruthy();
    const other = await context.newPage();
    await other.goto("/operations");
    await expect(other.getByRole("navigation")).toBeVisible();
    const loggedOut = other.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/v1/auth/logout" &&
        response.request().method() === "POST",
    );
    await other.getByRole("button", { name: "Выйти", exact: true }).click();
    expect((await loggedOut).status()).toBe(204);
    await expect(page.getByLabel("Логин", { exact: true })).toBeVisible();
    await login(other, "identity-race-new");
    await expect(other.getByRole("navigation")).toBeVisible();
    await expect(page.getByRole("navigation")).toBeVisible();
    await expect(page.locator(".account")).toHaveText(
      /^identity-race-new\s*Администратор$/,
    );
    const current = await page.request.get("/api/v1/profile");
    expect(current.status()).toBe(200);
    const currentProfile = await current.json();
    expect(currentProfile.login).toBe("identity-race-new");
    const currentSession = currentProfile.current_session_id;
    expect(currentSession).toBeTruthy();
    expect(currentSession).not.toBe(previousSession);
    await page.evaluate(() =>
      (
        window as unknown as { __loginRace: { release: () => void } }
      ).__loginRace.release(),
    );
    await expect.poll(async () => (await raceState()).released).toBe(true);
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await expect(page.getByRole("navigation")).toBeVisible();
    await expect(page.locator(".account")).toHaveText(
      /^identity-race-new\s*Администратор$/,
    );
    await expect(page).toHaveURL(/\/operations$/);
    const after = await page.request.get("/api/v1/profile");
    expect(after.status()).toBe(200);
    const afterProfile = await after.json();
    expect(afterProfile.login).toBe("identity-race-new");
    expect(afterProfile.current_session_id).toBe(currentSession);
    await other.close();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await cleanupSession(page);
    } catch (error) {
      if (!failed) throw error;
      console.error("Session cleanup failed", error);
    }
  }
});

async function expectSourceOffer(page: Page, baseURL: string) {
  for (const [metadataPath, label] of [
    ["/build-info.json", "Исходный код веб-интерфейса"],
    ["/backend-build-info.json", "Исходный код сервера"],
  ] as const) {
    const metadataResponse = await page.request.get(
      new URL(metadataPath, baseURL).toString(),
    );
    expect(metadataResponse.ok()).toBe(true);
    const metadata = await metadataResponse.json();
    expect(metadata.license).toBe("AGPL-3.0-only");
    expect(metadata.buildId).toMatch(/^[a-f0-9]{64}$/);
    expect(metadata.sourceSetId).toMatch(/^[a-f0-9]{64}$/);

    const sourceResponse = await page.request.get(
      new URL(metadata.sourceUrl, baseURL).toString(),
    );
    expect(sourceResponse.ok()).toBe(true);
    const archive = await sourceResponse.body();
    expect(createHash("sha256").update(archive).digest("hex")).toBe(
      metadata.sourceSha256,
    );

    const offer = page.locator(".source-offer");
    await expect(offer).toContainText(metadata.version);
    await expect(offer).toContainText(metadata.buildId);
    await expect(offer.getByRole("link", { name: label })).toHaveAttribute(
      "href",
      metadata.sourceUrl,
    );
  }
  const offer = page.locator(".source-offer");
  await expect(
    offer.getByRole("link", { name: "Лицензия Holotes" }),
  ).toHaveAttribute("href", "/LICENSE");
}

async function capture(page: Page, name: string) {
  const directory = process.env.HOLOTES_VISUAL_DIR;
  if (directory) {
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.screenshot({
      path: join(directory, name + ".png"),
      fullPage: true,
    });
  }
}

async function visualTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate(
    (value) => localStorage.setItem("holotes-theme", value),
    theme,
  );
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(page.getByRole("heading", { name: "Загрузка…" })).toHaveCount(0);
  const assessment = await page.evaluate(() => {
    function luminance(color: string) {
      const channels = color
        .match(/\d+/g)!
        .slice(0, 3)
        .map((value) => {
          const channel = Number(value) / 255;
          return channel <= 0.04045
            ? channel / 12.92
            : ((channel + 0.055) / 1.055) ** 2.4;
        });
      return (
        channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722
      );
    }
    function contrast(element: Element, foreground = "color") {
      const style = getComputedStyle(element);
      let surface: Element | null = element;
      while (
        surface &&
        getComputedStyle(surface).backgroundColor === "rgba(0, 0, 0, 0)"
      )
        surface = surface.parentElement;
      const pair = [
        style.getPropertyValue(foreground),
        surface
          ? getComputedStyle(surface).backgroundColor
          : getComputedStyle(document.body).backgroundColor,
      ]
        .map(luminance)
        .sort((a, b) => a - b);
      return (pair[1]! + 0.05) / (pair[0]! + 0.05);
    }
    const checks: [string, number, string?][] = [
      [".welcome-brand strong, .brand strong", 3],
      [".subtle", 4.5],
      [".primary", 4.5],
      [".company-name", 4.5],
      ["nav p", 4.5],
      ["nav a span", 4.5],
      ["nav a[aria-current] span", 4.5],
      [".account small", 4.5],
      ["main h1", 4.5],
      ["input", 4.5],
      ["input, select", 3, "border-top-color"],
      ["th", 4.5],
    ];
    return checks.flatMap(([selector, minimum, foreground]) =>
      [...document.querySelectorAll(selector)].map((element) => ({
        selector,
        minimum,
        ratio: contrast(element, foreground),
      })),
    );
  });
  for (const { selector, minimum, ratio } of assessment) {
    expect(
      ratio,
      `${theme}: ${selector} (${ratio.toFixed(2)}:1)`,
    ).toBeGreaterThanOrEqual(minimum);
  }
}

async function expectCenteredLogin(page: Page) {
  const footer = page.locator(".welcome > .source-offer");
  await expect(
    footer.getByRole("link", { name: "Исходный код сервера" }),
  ).toBeVisible();
  await expect(
    footer.getByRole("link", { name: "Исходный код веб-интерфейса" }),
  ).toBeVisible();
  const header = await page.locator(".welcome-brand").boundingBox();
  const card = await page.locator(".login-card").boundingBox();
  const screen = page.viewportSize();
  if (!header || !card || !screen) throw new Error("Missing login layout");
  const footerBounds = await footer.boundingBox();
  if (!footerBounds) throw new Error("Missing source offer layout");
  const footerInFlow = await footer.evaluate(
    (element) => getComputedStyle(element).position === "static",
  );
  const availableBottom = footerInFlow ? footerBounds.y : screen.height;
  expect(Math.abs(card.x + card.width / 2 - screen.width / 2)).toBeLessThan(2);
  expect(
    Math.abs(card.y + card.height / 2 - (availableBottom + header.height) / 2),
  ).toBeLessThan(2);
  expect(card.y + card.height).toBeLessThanOrEqual(footerBounds.y);
}

test("visual review of themes, fonts, roles and route permissions @case-identity-visual @phase-functional", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(75_000);
  const fonts: string[] = [];
  const external: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "font") fonts.push(request.url());
    if (new URL(request.url()).origin !== baseURL) external.push(request.url());
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Вход", exact: true }),
  ).toBeVisible();
  await expectSourceOffer(page, baseURL!);
  for (const theme of ["light", "dark"] as const) {
    await visualTheme(page, theme);
    await expect(
      page.getByRole("heading", { name: "Вход", exact: true }),
    ).toBeVisible();
    await expectCenteredLogin(page);
    await capture(page, `01-login-${theme}-1920x1080`);
  }
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Оформление" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Логин", { exact: true })).toBeFocused();
  expect(
    await page
      .getByLabel("Логин", { exact: true })
      .evaluate((element) => getComputedStyle(element).outlineStyle),
  ).toBe("solid");
  expect(
    await page.evaluate(async () => {
      const faces = await document.fonts.load("600 14px Inter", "Платёж ₽ € $");
      const context = document.createElement("canvas").getContext("2d")!;
      return (
        faces.some(
          (face) => face.status === "loaded" && face.family === "Inter",
        ) &&
        ["Ж", "я", "₽", "€", "$"].every((glyph) => {
          context.font = "600 32px monospace";
          const fallback = context.measureText(glyph).width;
          context.font = "600 32px Inter, monospace";
          return context.measureText(glyph).width !== fallback;
        })
      );
    }),
  ).toBe(true);
  expect(fonts.length).toBeGreaterThan(0);
  expect(
    fonts.every(
      (url) => new URL(url).pathname === "/fonts/InterVariable.woff2",
    ),
  ).toBe(true);
  expect(external).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectCenteredLogin(page);
  await capture(page, "01-login-mobile-390x844");
  await page.setViewportSize({ width: 1920, height: 1080 });

  await login(page);
  await expectSourceOffer(page, baseURL!);
  await expect(page.locator(".company-name")).toHaveText(
    "Бюро Северный Свет — Équipe Международных Финансов",
  );
  await page.goto("/users");
  for (const [theme, width, height] of [
    ["light", 1920, 1080],
    ["dark", 1366, 768],
  ] as const) {
    await page.setViewportSize({ width, height });
    await visualTheme(page, theme);
    if (theme === "light") {
      for (const selector of [".sidebar", ".toolbar"]) {
        await expect(page.locator(selector)).toHaveCSS(
          "background-color",
          "rgb(217, 52, 65)",
        );
      }
      for (const selector of [
        ".company-name",
        ".account",
        "nav p",
        "nav a:not([aria-current]) span",
      ]) {
        await expect(page.locator(selector).first()).toHaveCSS(
          "background-color",
          "rgba(0, 0, 0, 0)",
        );
      }
    }
    await expect(
      page.getByRole("heading", { name: "Пользователи", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("table")).toBeVisible();
    await capture(page, `02-admin-${theme}-${width}x${height}`);
  }
  for (const [username, role] of [
    ["visual-editor", "editor"],
    ["visual-viewer", "viewer"],
  ] as const) {
    const proof = await (await page.request.get("/api/v1/auth/csrf")).json();
    const create = (password: string) =>
      page.request.post("/api/v1/users", {
        headers: { origin: baseURL!, "x-csrf-token": proof.csrf_token },
        data: { login: username, role, password },
      });
    if (role === "viewer") {
      for (const invalid of ["", "🦊".repeat(129)]) {
        const response = await create(invalid);
        expect(response.status()).toBe(400);
        expect((await response.json()).code).toBe("invalid_password_length");
      }
    }
    const secret = role === "editor" ? "🦊".repeat(128) : " я ";
    const created = await create(secret);
    expect(created.status()).toBe(201);
    const context = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: true,
      viewport: { width: 1366, height: 768 },
      colorScheme: "light",
    });
    try {
      const member = await context.newPage();
      await member.goto("/");
      await login(member, username, secret);
      await expectSourceOffer(member, baseURL!);
      const navigation = member.getByRole("navigation");
      await expect(
        navigation.getByRole("link", { name: "P&L", exact: true }),
      ).toBeVisible();
      await expect(
        navigation.getByRole("link", { name: "Пользователи" }),
      ).toHaveCount(0);
      await expect(navigation.getByText("Администрирование")).toHaveCount(0);
      if (role === "viewer") {
        await expect(
          navigation.getByText("Данные", { exact: true }),
        ).toHaveCount(0);
        for (const path of [
          "operations",
          "classification",
          "rules",
          "import",
        ]) {
          await member.goto("/" + path);
          await expect(member.getByRole("alert")).toHaveText(
            "У вас нет доступа к этому разделу.",
          );
          await expect(
            member.getByRole("heading", { name: "Раздел в разработке" }),
          ).toHaveCount(0);
        }
      } else {
        await expect(
          navigation.getByText("Данные", { exact: true }),
        ).toBeVisible();
      }
      await member.goto("/audit");
      await expect(member.getByRole("alert")).toHaveText(
        "У вас нет доступа к этому разделу.",
      );
      expect((await member.request.get("/api/v1/audit")).status()).toBe(403);
      await member.goto(role === "viewer" ? "/pnl" : "/operations");
      await expect(
        member.getByRole("heading", {
          name:
            role === "viewer" ? "Раздел в разработке" : "Поступления за период",
        }),
      ).toBeVisible();
      await capture(member, `03-${role}-light-1366x768`);
    } finally {
      await context.close();
    }
  }

  await page.goto("/audit");
  const auditDiagnostics: {
    status: number;
    count?: number;
    system?: number;
    viewer?: number;
    hasNext?: boolean;
  }[] = [];
  try {
    let before: number | null = null;
    for (let index = 0; index < 20; index++) {
      const response = await page.request.get(
        `/api/v1/audit?limit=30${before === null ? "" : `&before=${before}`}`,
      );
      if (!response.ok()) {
        auditDiagnostics.push({ status: response.status() });
        break;
      }
      const result = (await response.json()) as {
        events: { actor_id: string | null; actor_login: string | null }[];
        next_before: number | null;
      };
      auditDiagnostics.push({
        status: response.status(),
        count: result.events.length,
        system: result.events.filter((event) => event.actor_id === null).length,
        viewer: result.events.filter(
          (event) => event.actor_login === "visual-viewer",
        ).length,
        hasNext: result.next_before !== null,
      });
      before = result.next_before;
      if (before === null) break;
    }
  } catch {
    auditDiagnostics.push({ status: 0 });
  }
  await test.info().attach("audit-page-counts", {
    body: JSON.stringify(auditDiagnostics),
    contentType: "application/json",
  });
  const missingActors = new Set(["e2e-admin", "Система", "visual-viewer"]);
  const next = page.getByRole("button", { name: "Далее", exact: true });
  await expect(page.getByRole("table")).toBeVisible();
  for (;;) {
    for (const actor of missingActors) {
      if (
        await page
          .getByRole("cell", { name: actor, exact: true })
          .first()
          .isVisible()
      )
        missingActors.delete(actor);
    }
    if (missingActors.size === 0 || !(await next.isEnabled())) break;
    const previousRows = await page.getByRole("table").innerText();
    const response = page.waitForResponse(
      (item) =>
        new URL(item.url()).pathname === "/api/v1/audit" &&
        item.request().method() === "GET",
    );
    await next.click();
    expect((await response).status()).toBe(200);
    await expect
      .poll(() => page.getByRole("table").innerText())
      .not.toBe(previousRows);
  }
  expect([...missingActors]).toEqual([]);
  await capture(page, "04-audit-dark-1366x768");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/operations");
  const menu = page.getByRole("button", { name: "Основная навигация" });
  const mobileMain = page.locator("main");
  await expect(
    mobileMain.getByRole("heading", { name: "Операции", exact: true }),
  ).toBeVisible();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  const closed = await mobileMain.boundingBox();
  await capture(page, "05-mobile-closed-390x844");
  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("link", { name: "Операции", exact: true }),
  ).toBeFocused();
  const opened = await mobileMain.boundingBox();
  expect(opened?.y).toBe(closed?.y);
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await menu.click();
  await capture(page, "05-mobile-open-390x844");
  await page.getByRole("link", { name: "P&L", exact: true }).click();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(mobileMain).toBeFocused();
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Вход", exact: true }),
  ).toBeVisible();
});

test("setup is informational with no web bootstrap @case-setup @phase-setup", async ({
  page,
}) => {
  const [authStatus] = await Promise.all([
    page.waitForResponse(
      (item) =>
        new URL(item.url()).pathname === "/api/v1/auth/status" &&
        item.request().method() === "GET",
    ),
    page.goto("/users"),
  ]);
  expect(authStatus.status()).toBe(200);
  expect(await authStatus.json()).toMatchObject({ initialized: false });
  await expect(
    page.getByRole("heading", { name: "Требуется настройка" }),
  ).toBeVisible();
  await expect(page.getByRole("form")).toHaveCount(0);
  expect((await page.request.get("/api/v1/auth/status")).status()).toBe(200);
  const landing = await page.request.get("/");
  const denied = await page.request.get("/api/v1/profile");
  expect(denied.status()).toBe(401);
  for (const response of [landing, denied]) {
    expect(response.headers()).toMatchObject({
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
    });
    expect(response.headers()["content-security-policy"]).toContain(
      "frame-ancestors 'none'",
    );
    expect(response.headers()["content-security-policy"]).toContain(
      "default-src 'self'",
    );
    expect(response.headers()).not.toHaveProperty("server");
  }
  expect(denied.headers()["cache-control"]).toBe("no-store");
  expect((await page.request.get("/internal/health")).status()).toBe(404);
  expect((await page.request.get("/api/v1/auth/initialize")).status()).toBe(
    404,
  );
});

test("prepare isolated authentication account @case-auth-prep @phase-auth-prep", async ({
  page,
  baseURL,
}) => {
  try {
    await page.goto("/");
    await login(page);
    await expect(page.getByRole("navigation")).toBeVisible();
    const csrfResponse = await page.request.get("/api/v1/auth/csrf");
    const proof = await csrfResponse.json();
    const csrfHeader = proof.csrf_token;
    for (const name of [
      "identity-sessions",
      "identity-race-old",
      "identity-race-new",
      "clear-late-poll",
    ]) {
      const created = await page.request.post("/api/v1/users", {
        headers: { origin: baseURL!, "x-csrf-token": csrfHeader },
        data: { login: name, role: "administrator", password: fixturePassword },
      });
      expect(created.status()).toBe(201);
    }
    await page.getByRole("button", { name: "Выйти", exact: true }).click();
  } catch (error) {
    try {
      await captureCi9Observation(page.context());
    } catch {
      // The fixture keeps a bounded fallback snapshot if capture is unavailable.
    }
    throw error;
  }
});

test("Russian shell, reload, two devices, secure cookie and logout @case-identity-two-devices @phase-functional", async ({
  page,
  browser,
  baseURL,
}) => {
  let failed = false;
  let second: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    await page.goto("/operations");
    await login(page, "identity-sessions", "invalid-e2e-password", 401);
    await expect(page.getByRole("alert")).toContainText(
      "Неверный логин или пароль",
    );
    await login(page, "identity-sessions");
    await expect(
      page.getByRole("heading", { name: "Поступления за период" }),
    ).toBeVisible();
    const navigation = page.getByRole("navigation");
    for (const section of [
      "Операции",
      "Классификация",
      "Правила",
      "P&L",
      "ДДС",
      "Юнит-экономика",
      "Платёжный календарь",
      "Импорт",
      "Настройки",
    ]) {
      await expect(
        navigation.getByRole("link", { name: section, exact: true }),
      ).toBeVisible();
    }
    const cookie = (await page.context().cookies()).find(
      (item) => item.name === "__Host-holotes_session",
    );
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      domain: "localhost",
    });
    expect(await page.evaluate(() => document.cookie)).not.toContain(
      "holotes_session",
    );
    await page.reload();
    await expect(page.getByRole("heading", { name: "Операции" })).toBeVisible();
    second = await browser.newContext({ baseURL, ignoreHTTPSErrors: true });
    const secondPageForCleanup = await second.newPage();
    let secondFailed = false;
    try {
      const secondPage = secondPageForCleanup;
      await secondPage.goto("/");
      await login(secondPage, "identity-sessions");
      await expect(
        secondPage.getByRole("heading", { name: "Операции" }),
      ).toBeVisible();
      const [sessionsRequest] = await Promise.all([
        page.waitForRequest(
          (request) =>
            new URL(request.url()).pathname === "/api/v1/sessions" &&
            request.method() === "GET",
        ),
        (async () => {
          await navigation.getByRole("link", { name: "Настройки" }).click();
          await expect(page).toHaveURL(/\/settings$/);
          await expect(
            page.getByRole("heading", { name: "Настройки", exact: true }),
          ).toBeVisible();
        })(),
      ]);
      const sessions = await sessionsRequest.response();
      if (!sessions) throw new Error("Sessions request failed");
      expect(sessions.status()).toBe(200);
      const entries = (await sessions.json()) as {
        id: string;
        current: boolean;
      }[];
      const firstProfile = await page.request.get("/api/v1/profile");
      const secondProfile = await secondPage.request.get("/api/v1/profile");
      expect(firstProfile.status()).toBe(200);
      expect(secondProfile.status()).toBe(200);
      const firstUser = await firstProfile.json();
      const secondUser = await secondProfile.json();
      expect(firstUser.login).toBe("identity-sessions");
      expect(secondUser.id).toBe(firstUser.id);
      expect(secondUser.login).toBe(firstUser.login);
      expect(firstUser.current_session_id).not.toBe(
        secondUser.current_session_id,
      );
      expect(entries).toHaveLength(2);
      expect(entries.find((entry) => entry.current)?.id).toBe(
        firstUser.current_session_id,
      );
      expect(entries.find((entry) => !entry.current)?.id).toBe(
        secondUser.current_session_id,
      );
      const sessionCount = entries.length;
      await test.info().attach("active-session-count", {
        body: JSON.stringify({
          status: sessions.status(),
          count: sessionCount,
        }),
        contentType: "application/json",
      });
      await expect(page.getByText("2 активных сеанса")).toBeVisible();
      await page.getByRole("button", { name: "Отозвать" }).click();
      await expect(page.getByText("1 активный сеанс")).toBeVisible();
      const remaining = await page.request.get("/api/v1/sessions");
      expect(remaining.status()).toBe(200);
      const remainingEntries = await remaining.json();
      expect(remainingEntries).toHaveLength(1);
      expect(remainingEntries[0]).toMatchObject({
        id: firstUser.current_session_id,
        current: true,
      });
      await secondPage.reload();
      await expect(
        secondPage.getByRole("heading", { name: "Вход", exact: true }),
      ).toBeVisible();
    } catch (error) {
      secondFailed = true;
      throw error;
    } finally {
      try {
        await cleanupSession(secondPageForCleanup);
      } catch (error) {
        if (!secondFailed) throw error;
        console.error("Session cleanup failed", error);
      } finally {
        try {
          await second.close();
        } catch (error) {
          if (!secondFailed) throw error;
          console.error("Context cleanup failed", error);
        }
      }
    }
    await page.getByRole("button", { name: "Выйти", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Вход", exact: true }),
    ).toBeVisible();
    expect((await page.request.get("/api/v1/profile")).status()).toBe(401);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await cleanupSession(page);
    } catch (error) {
      if (!failed) throw error;
      console.error("Session cleanup failed", error);
    }
  }
});

test("administration, role denial, missing locale fallback and password change @case-identity-admin @phase-functional", async ({
  page,
  browser,
  baseURL,
}) => {
  const viewerSecret = fixturePassword.slice(0, 48);
  await page.goto("/users");
  await login(page);
  await expect(
    page.getByRole("heading", { name: "Новый пользователь" }),
  ).toBeVisible();
  await page.getByLabel("Логин").fill("e2e-viewer");
  await page.getByLabel("Новый пароль", { exact: true }).fill(viewerSecret);
  await page.getByLabel("Повторите пароль", { exact: true }).fill(viewerSecret);
  const creation = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/users" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Создать" }).click();
  const created = await creation;
  expect(created.status()).toBe(201);
  const viewerId = (await created.json()).id;
  await expect(
    page.getByRole("cell", { name: "e2e-viewer", exact: true }),
  ).toBeVisible();
  const audit = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/v1/audit",
  );
  await page.getByRole("link", { name: "Журнал аудита" }).click();
  const auditResponse = await audit;
  expect(auditResponse.status()).toBe(200);
  const auditPage = await auditResponse.json();
  const ids: number[] = auditPage.events.map(
    (event: { id: number }) => event.id,
  );
  expect(ids).toEqual([...new Set(ids)].sort((a, b) => b - a));
  expect(auditPage.events).toContainEqual(
    expect.objectContaining({ action: "user_created", target_id: viewerId }),
  );
  if (auditPage.next_before !== null) {
    expect(auditPage.next_before).toBe(ids.at(-1));
    const older = await page.request.get(
      `/api/v1/audit?limit=30&before=${auditPage.next_before}`,
    );
    expect(older.ok()).toBe(true);
    for (const event of (await older.json()).events) {
      expect(event.id).toBeLessThan(auditPage.next_before);
    }
  }
  await expect(
    page
      .getByRole("row")
      .filter({
        has: page.getByRole("cell", { name: "e2e-viewer", exact: true }),
      })
      .getByRole("cell", { name: "Пользователь создан", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Выйти", exact: true }).click();

  const viewers = await browser.newContext({
    baseURL,
    ignoreHTTPSErrors: true,
  });
  try {
    const viewer = await viewers.newPage();
    await viewer.goto("/users");
    await login(viewer, "e2e-viewer", viewerSecret);
    await expect(
      viewer.getByText("У вас нет доступа к этому разделу."),
    ).toBeVisible();
    expect((await viewer.request.get("/api/v1/users")).status()).toBe(403);
    const locale = await viewer.evaluate(async () => {
      const current = await (await fetch("/api/v1/profile")).json();
      const { csrf_token } = await (await fetch("/api/v1/auth/csrf")).json();
      const updated = await fetch("/api/v1/profile", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrf_token,
        },
        body: JSON.stringify({ locale: "en", version: current.version }),
      });
      return updated.status;
    });
    expect(locale).toBe(200);
    await viewer.goto("/settings");
    await expect(
      viewer.getByRole("heading", { name: "Профиль" }),
    ).toBeVisible();
    await expect(viewer.locator("html")).toHaveAttribute("lang", "ru");
    await viewer.getByLabel("Текущий пароль").fill(viewerSecret);
    await viewer.getByLabel("Новый пароль", { exact: true }).fill("🦊");
    await expect(viewer.getByText(/Короткий пароль/)).toBeVisible();
    await viewer.getByLabel("Повторите пароль").fill("я");
    await viewer.getByRole("button", { name: "Сменить пароль" }).click();
    await expect(viewer.getByRole("alert")).toContainText(
      "Пароли не совпадают",
    );
    await viewer.getByLabel("Повторите пароль").fill("🦊");
    await viewer.getByRole("button", { name: "Сменить пароль" }).click();
    await expect(
      viewer.getByText("Пароль изменён", { exact: true }),
    ).toBeVisible();
    await viewer.getByRole("button", { name: "Выйти", exact: true }).click();
    await login(viewer, "e2e-viewer", "🦊");
    await expect(
      viewer.getByRole("heading", { name: "Профиль" }),
    ).toBeVisible();
  } finally {
    await viewers.close();
  }
});

test("mobile navigation, two themes and backend timeout state @case-identity-mobile @phase-functional", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await expect(
    page.getByRole("link", { name: "Исходный код сервера" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Исходный код веб-интерфейса" }),
  ).toBeVisible();
  await login(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Оформление" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("button", { name: "Основная навигация" }).click();
  await page.getByRole("link", { name: "P&L", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "P&L", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await page.route("**/api/v1/auth/status", (route) => route.abort());
  await page.reload();
  await expect(
    page.getByRole("heading", { name: /Сервер временно недоступен/ }),
  ).toBeVisible();
});
