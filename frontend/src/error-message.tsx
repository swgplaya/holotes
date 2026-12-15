// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { ApiError } from "./api";
import type { Translate } from "./format";

const keys = {
  unauthorized: "errors-unauthorized",
  session: "errors-session",
  csrf_rejected: "errors-csrf",
  forbidden: "errors-forbidden",
  invalid_input: "errors-invalid",
  invalid_password_length: "errors-password-length",
  password_mismatch: "errors-password-mismatch",
  conflict: "errors-conflict",
  classification_conflict: "errors-classification-conflict",
  rule_category_unknown: "errors-rule-category-unknown",
  rule_category_ambiguous: "errors-rule-category-ambiguous",
  last_administrator: "errors-last-administrator",
  rate_limited: "errors-rate-limited",
  bank_capacity: "errors-bank-capacity",
  bank_busy: "errors-bank-busy",
  file_too_large: "errors-file-too-large",
  amount_overflow: "errors-amount-overflow",
  import_storage_unavailable: "errors-import-storage",
  not_found: "errors-route-not-found",
} as const;

export function ErrorMessage({ error, t }: { error: unknown; t: Translate }) {
  if (!error) return null;
  const key =
    error instanceof ApiError
      ? (keys[error.code as keyof typeof keys] ?? "errors-unavailable")
      : "errors-unavailable";
  return (
    <div role="alert" className="notice error">
      {t(key)}
      {error instanceof ApiError && error.requestId && (
        <small>{t("errors-request", { id: error.requestId })}</small>
      )}
    </div>
  );
}
