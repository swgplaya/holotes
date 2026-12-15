// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

export type Role = "administrator" | "editor" | "viewer";

export type Permission =
  | "read_data"
  | "edit_data"
  | "read_finance"
  | "edit_finance"
  | "administer_financial_data"
  | "administer_identity"
  | "manage_profile";

export interface User {
  id: string;
  login: string;
  role: Role;
  active: boolean;
  locale: string;
  version: number;
  created_at: number;
  updated_at: number;
}

export interface Session {
  id: string;
  current: boolean;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
}

export interface Account extends User {
  current_session_id: string;
  company_name: string;
  permissions: Permission[];
}

export interface AuditPage {
  events: {
    id: number;
    action: string;
    actor_id: string | null;
    actor_login: string | null;
    target_id: string | null;
    target_login: string | null;
    occurred_at: number;
    request_id: string | null;
    bank_batch_id: string | null;
    bank_transaction_id: string | null;
  }[];
  next_before: number | null;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    public requestId: string | null = null,
  ) {
    super(code);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    credentials: "same-origin",
    cache: "no-store",
    ...init,
  }).catch(() => {
    throw new ApiError(503, "identity_unavailable");
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new ApiError(
      response.status,
      error?.code ?? "identity_unavailable",
      response.headers.get("x-request-id"),
    );
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

export function read<T>(path: string, signal?: AbortSignal) {
  return request<T>(path, { signal });
}

export async function write<T>(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: object,
  idempotencyKey?: string,
  signal?: AbortSignal,
): Promise<T> {
  const { csrf_token } = await read<{ csrf_token: string }>(
    "/auth/csrf",
    signal,
  );
  return request<T>(path, {
    method,
    signal,
    headers: {
      "x-csrf-token": csrf_token,
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function upload<T>(file: File): Promise<T> {
  const { csrf_token } = await read<{ csrf_token: string }>("/auth/csrf");
  return request<T>("/imports/previews", {
    method: "POST",
    headers: {
      "x-csrf-token": csrf_token,
      "content-type": "application/octet-stream",
      "x-filename": encodeURIComponent(file.name),
    },
    body: file,
  });
}

export async function uploadRuleConfig<T>(file: File): Promise<T> {
  const { csrf_token } = await read<{ csrf_token: string }>("/auth/csrf");
  return request<T>("/rules/config/previews", {
    method: "POST",
    headers: {
      "x-csrf-token": csrf_token,
      "content-type": "application/octet-stream",
    },
    body: file,
  });
}
