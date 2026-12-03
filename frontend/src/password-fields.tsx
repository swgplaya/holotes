// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { useId, useState } from "react";
import { ApiError } from "./api";
import type { Translate } from "./format";

export function newPassword(data: FormData) {
  const password = data.get("password");
  if (
    typeof password !== "string" ||
    !password ||
    Array.from(password).length > 128
  ) {
    throw new ApiError(400, "invalid_password_length");
  }
  if (password !== data.get("confirmation")) {
    throw new ApiError(400, "password_mismatch");
  }
  return password;
}

export function PasswordFields({ t }: { t: Translate }) {
  const [length, setLength] = useState(0);
  const feedback = useId();
  const weak = length > 0 && length < 15;
  return (
    <>
      <label>
        {t("profile-new-password")}
        <input
          name="password"
          type="password"
          autoComplete="new-password"
          aria-required="true"
          aria-describedby={weak ? feedback : undefined}
          onInput={(event) =>
            setLength(Array.from(event.currentTarget.value).length)
          }
        />
      </label>
      <label>
        {t("password-confirm")}
        <input
          name="confirmation"
          type="password"
          autoComplete="new-password"
          aria-required="true"
        />
      </label>
      {weak && (
        <p id={feedback} className="notice warning" role="status">
          {t("password-weak")}
        </p>
      )}
    </>
  );
}
