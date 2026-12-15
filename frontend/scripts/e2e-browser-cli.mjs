// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

process.env.HOLOTES_E2E_BROWSER_OWNER = String(process.pid);
await import("../node_modules/@playwright/test/cli.js");
