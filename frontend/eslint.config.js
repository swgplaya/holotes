// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import js from "@eslint/js";
import ts from "typescript-eslint";

export default ts.config(
  {
    ignores: [
      "dist/",
      ".test-data/",
      "src/messages.generated.ts",
      "playwright-report/",
      "test-results/",
    ],
  },
  { ...js.configs.recommended, files: ["src/**/*.{ts,tsx}"] },
  ...ts.configs.recommended,
);
