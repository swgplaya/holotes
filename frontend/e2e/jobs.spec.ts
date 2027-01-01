// SPDX-License-Identifier: AGPL-3.0-only
import { test as base, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clearRetry, signIn, createEditor, twoTabs } from "./job-stories";

type Installation = { origin: string; password: string };
const test = base.extend<{ installation: Installation }>({
  installation: async ({}, use, info) => {
    const target = JSON.parse(process.env.PILOT_TARGETS ?? "{}")[info.title];
    if (!target?.password || !/^https:\/\/localhost:\d+$/.test(target.origin))
      throw Error("Missing pilot installation");
    await use(target);
  },
  baseURL: async ({ installation }, use) => use(installation.origin),
  page: async ({ page, context }, use) => {
    const state = await context.storageState();
    expect(state.cookies.length + state.origins.length).toBe(0);
    await use(page);
  },
});

function record(title: string, job: object) {
  return writeFile(
    join(process.env.PILOT_DIR!, title + ".json"),
    JSON.stringify(job),
    { flag: "wx" },
  );
}

function tabs() {
  test(
    "jobs-two-tabs",
    { tag: ["@case-jobs-two-tabs", "@phase-functional"] },
    async ({ page, browser, baseURL, installation: { password } }, info) => {
      const user = "rules-" + randomUUID().slice(0, 12);
      const admin = await browser.newContext({
        baseURL,
        ignoreHTTPSErrors: true,
      });
      let actor: string;
      try {
        const setup = await admin.newPage();
        await signIn(setup, password);
        const editor = await (await createEditor(setup, user, password)).json();
        expect(editor).toMatchObject({
          login: user,
          role: "editor",
          id: expect.any(String),
        });
        actor = editor.id;
      } finally {
        await admin.close();
      }
      await signIn(page, password, user);
      await record(info.title, await twoTabs(page, user, actor));
    },
  );
}
function clear() {
  test(
    "clear-retry-accepted",
    { tag: ["@case-clear-retry-accepted", "@phase-functional"] },
    async ({ page, installation }, info) => {
      await record(info.title, await clearRetry(page, installation.password));
    },
  );
}

// Playwright runs tests in this file in declaration order.
if (process.env.PILOT_REVERSE) {
  clear();
  tabs();
} else {
  tabs();
  clear();
}
