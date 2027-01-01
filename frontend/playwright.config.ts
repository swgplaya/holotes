// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { defineConfig } from "@playwright/test";

const baseURL = process.env.HOLOTES_E2E_URL;
const jobs = process.env.PILOT_DIR;
// Automatic accessibility snapshots may include values of password fields.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
if (!baseURL || !/^https:\/\/localhost:\d+$/.test(baseURL)) {
  throw new Error("Run the isolated HTTPS stand with npm run test:compose");
}
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  ...(jobs
    ? {
        testMatch: "jobs.spec.ts",
        forbidOnly: true,
        projects: [{ name: "chromium" }],
        outputDir: jobs + "/output",
      }
    : {}),
  reporter: jobs
    ? [
        ["./scripts/e2e-reporter.mjs"],
        ["json", { outputFile: jobs + "/report.json" }],
      ]
    : process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT
      ? [
          ...(!process.env.HOLOTES_E2E_DISCOVERY
            ? ([
                ["line"],
                ...(process.env.GITHUB_ACTIONS ? [["github"]] : []),
              ] as [string][])
            : []),
          ["./scripts/e2e-reporter.mjs"],
        ]
      : process.env.GITHUB_ACTIONS
        ? [["line"], ["github"]]
        : "line",
  use: {
    baseURL,
    browserName: "chromium",
    ignoreHTTPSErrors: true,
    trace: "off",
    screenshot: "off",
    launchOptions: { executablePath: process.env.HOLOTES_BROWSER_PATH },
  },
});
