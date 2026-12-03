// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { defineConfig } from "@playwright/test";

const baseURL = process.env.HOLOTES_E2E_URL;
if (!baseURL || !/^https:\/\/localhost:\d+$/.test(baseURL)) {
  throw new Error("Run the isolated HTTPS stand with npm run test:compose");
}
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  reporter: process.env.GITHUB_ACTIONS ? [["line"], ["github"]] : "line",
  use: {
    baseURL,
    browserName: "chromium",
    ignoreHTTPSErrors: true,
    launchOptions: { executablePath: process.env.HOLOTES_BROWSER_PATH },
  },
});
