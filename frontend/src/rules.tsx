// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { useEffect, useRef, useState } from "react";
import { read, uploadRuleConfig, write } from "./api";
import { ErrorMessage } from "./error-message";
import type { Translate } from "./format";
import type { Messages } from "./messages.generated";

type Category = {
  id: number;
  report_kind: string;
  builtin_code: string | null;
  custom_name: string | null;
};
type Rule = {
  id: string;
  version: number;
  name: string;
  priority: number;
  is_active: boolean;
  direction_filter: string;
  match_field: string;
  match_type: string;
  match_value: string;
  amount_operator: string;
  amount_value_minor: string | null;
  amount_value_to_minor: string | null;
  pnl_include: boolean | null;
  pnl_category_id: number | null;
  cf_include: boolean | null;
  cf_category_id: number | null;
};
type RuleData = Omit<Rule, "id" | "version">;
type Props = {
  t: Translate;
  onError: (error: unknown) => void;
  admin: boolean;
  userId: string;
  sessionId: string;
  onRevalidate: () => void;
};
type ConfigPreview = {
  id: string;
  received: number;
  valid_unique: number;
  duplicates_in_file: number;
  duplicates_in_database: number;
};
const emptyRule = (): RuleData => ({
  name: "",
  priority: 0,
  is_active: true,
  direction_filter: "any",
  match_field: "all_text",
  match_type: "contains",
  match_value: "",
  amount_operator: "any",
  amount_value_minor: null,
  amount_value_to_minor: null,
  pnl_include: null,
  pnl_category_id: null,
  cf_include: null,
  cf_category_id: null,
});

export function Rules({
  t,
  onError,
  admin,
  userId,
  sessionId,
  onRevalidate,
}: Props) {
  const [rules, setRules] = useState<Rule[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [form, setForm] = useState<RuleData>(emptyRule);
  const [editing, setEditing] = useState<Rule>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [file, setFile] = useState<File>();
  const [fileInputKey, setFileInputKey] = useState(0);
  const [preview, setPreview] = useState<ConfigPreview>();
  const [mode, setMode] = useState("merge");

  const commands = useRef(new Map<string, string>());
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      read<Rule[]>("/rules", controller.signal),
      read<Category[]>("/categories", controller.signal),
    ])
      .then(([items, values]) => {
        if (!controller.signal.aborted) {
          setRules(items);
          setCategories(values);
          setError(undefined);
        }
      })
      .catch((issue: unknown) => {
        if (!controller.signal.aborted) {
          setError(issue);
          onError(issue);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [revision, onError]);
  async function mutate(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    body: object,
  ) {
    const signature = JSON.stringify([method, path, body]);
    let key = commands.current.get(signature);
    if (!key) {
      key = crypto.randomUUID();
      commands.current.set(signature, key);
    }
    setBusy(true);
    try {
      const value = await write<{
        checked: number;
        matched: number;
        unmatched: number;
      }>(method, path, body, key);
      commands.current.delete(signature);
      setError(undefined);
      setRevision((n) => n + 1);
      return value;
    } catch (issue) {
      setError(issue);
      onError(issue);
      return undefined;
    } finally {
      setBusy(false);
    }
  }
  function report(kind: "pnl" | "cf") {
    const include = kind === "pnl" ? form.pnl_include : form.cf_include;
    const category =
      kind === "pnl" ? form.pnl_category_id : form.cf_category_id;
    return (
      <fieldset>
        <legend>
          {t(
            kind === "pnl" ? "classification-pnl" : "classification-cash-flow",
          )}
        </legend>
        <label>
          {t("classification-decision")}
          <select
            value={include === null ? "" : String(include)}
            onChange={(e) => {
              const value =
                e.target.value === "" ? null : e.target.value === "true";
              setForm(
                kind === "pnl"
                  ? { ...form, pnl_include: value, pnl_category_id: null }
                  : { ...form, cf_include: value, cf_category_id: null },
              );
            }}
          >
            <option value="">{t("classification-undecided")}</option>
            <option value="true">{t("classification-include")}</option>
            <option value="false">{t("classification-exclude")}</option>
          </select>
        </label>
        {include === true && (
          <label>
            {t("classification-category")}
            <select
              required
              value={category ?? ""}
              onChange={(e) => {
                const id = e.target.value ? Number(e.target.value) : null;
                setForm(
                  kind === "pnl"
                    ? { ...form, pnl_category_id: id }
                    : { ...form, cf_category_id: id },
                );
              }}
            >
              <option value="">{t("classification-select-category")}</option>
              {categories
                .filter(
                  (c) =>
                    c.report_kind === (kind === "pnl" ? "pnl" : "cash_flow"),
                )
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.custom_name ??
                      t(
                        `category-${c.builtin_code?.replaceAll("_", "-")}` as Extract<
                          keyof Messages,
                          `category-${string}`
                        >,
                      )}
                  </option>
                ))}
            </select>
          </label>
        )}
      </fieldset>
    );
  }
  return (
    <section className="panel">
      <ErrorMessage error={error} t={t} />
      <section className="panel">
        <h2>{t("rules-config")}</h2>
        <a
          className="secondary bank-download"
          href="/api/v1/rules/config"
          download
        >
          {t("rules-export")}
        </a>
        <label>
          {t("rules-config-file")}
          <input
            key={fileInputKey}
            type="file"
            accept="application/json,.json"
            onChange={(event) => {
              setFile(event.target.files?.[0]);
              setPreview(undefined);
            }}
          />
        </label>
        <button
          type="button"
          disabled={busy || !file || file.size > 1_048_576}
          onClick={() => {
            if (!file) return;
            setBusy(true);
            void uploadRuleConfig<ConfigPreview>(file)
              .then((value) => {
                setPreview(value);
                setError(undefined);
              })
              .catch((issue: unknown) => {
                setError(issue);
                onError(issue);
              })
              .finally(() => setBusy(false));
          }}
        >
          {t("rules-config-preview")}
        </button>
        {file && file.size > 1_048_576 && (
          <p role="alert">{t("rules-config-too-large")}</p>
        )}
        {preview && (
          <div>
            <p>
              {t("rules-config-summary", {
                received: String(preview.received),
                unique: String(preview.valid_unique),
                file: String(preview.duplicates_in_file),
                database: String(preview.duplicates_in_database),
              })}
            </p>
            <label>
              {t("rules-config-mode")}
              <select
                value={mode}
                onChange={(event) => setMode(event.target.value)}
              >
                <option value="merge">{t("rules-config-merge")}</option>
                {admin && (
                  <option value="replace">{t("rules-config-replace")}</option>
                )}
              </select>
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (
                  mode === "replace" &&
                  !window.confirm(t("rules-config-confirm-replace"))
                )
                  return;
                void mutate(
                  "POST",
                  `/rules/config/previews/${preview.id}/confirm`,
                  { mode },
                ).then((value) => {
                  if (value) {
                    setPreview(undefined);
                    setFile(undefined);
                    setFileInputKey((key) => key + 1);
                  }
                });
              }}
            >
              {t("rules-config-confirm")}
            </button>
          </div>
        )}
      </section>
      <h2>{t("rules-list")}</h2>
      {loading ? (
        <p>{t("rules-loading")}</p>
      ) : rules.length === 0 ? (
        <p>{t("rules-empty")}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>{t("rules-name")}</th>
              <th>{t("rules-priority")}</th>
              <th>{t("rules-active")}</th>
              <th>{t("classification-action")}</th>
            </tr>
          </thead>
          <tbody>
            {rules.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td>
                <td>{r.priority}</td>
                <td>{t(r.is_active ? "rules-enabled" : "rules-disabled")}</td>
                <td>
                  <button
                    type="button"
                    onClick={() => {
                      setEditing(r);
                      setForm({
                        name: r.name,
                        priority: r.priority,
                        is_active: r.is_active,
                        direction_filter: r.direction_filter,
                        match_field: r.match_field,
                        match_type: r.match_type,
                        match_value: r.match_value,
                        amount_operator: r.amount_operator,
                        amount_value_minor: r.amount_value_minor,
                        amount_value_to_minor: r.amount_value_to_minor,
                        pnl_include: r.pnl_include,
                        pnl_category_id: r.pnl_category_id,
                        cf_include: r.cf_include,
                        cf_category_id: r.cf_category_id,
                      });
                    }}
                  >
                    {t("rules-edit")}
                  </button>{" "}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(t("rules-confirm-delete")))
                        void mutate(
                          "DELETE",
                          `/rules/${r.id}?version=${r.version}`,
                          {},
                        );
                    }}
                  >
                    {t("rules-delete")}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <RulesJob
        t={t}
        userId={userId}
        sessionId={sessionId}
        onRevalidate={onRevalidate}
        disabled={busy}
      />
      <h2>{t(editing ? "rules-edit" : "rules-create")}</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const path = editing ? `/rules/${editing.id}` : "/rules";
          const body = editing
            ? { version: editing.version, rule: form }
            : form;
          void mutate(editing ? "PUT" : "POST", path, body).then((value) => {
            if (value) {
              setEditing(undefined);
              setForm(emptyRule());
            }
          });
        }}
      >
        <label>
          {t("rules-name")}
          <input
            required
            maxLength={200}
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>
        <label>
          {t("rules-priority")}
          <input
            type="number"
            value={form.priority}
            onChange={(e) =>
              setForm({ ...form, priority: Number(e.target.value) })
            }
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={form.is_active}
            onChange={(e) => setForm({ ...form, is_active: e.target.checked })}
          />
          {t("rules-active")}
        </label>
        <label>
          {t("rules-direction")}
          <select
            value={form.direction_filter}
            onChange={(e) =>
              setForm({ ...form, direction_filter: e.target.value })
            }
          >
            {(["any", "income", "expense"] as const).map((v) => (
              <option key={v} value={v}>
                {t(`rules-direction-${v}`)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("rules-field")}
          <select
            value={form.match_field}
            onChange={(e) => setForm({ ...form, match_field: e.target.value })}
          >
            {(
              [
                "all_text",
                "counterparty_name",
                "counterparty_inn",
                "bank_category",
                "description",
                "payment_purpose",
                "mcc",
                "tax_code",
              ] as const
            ).map((v) => (
              <option key={v} value={v}>
                {t(
                  `rules-field-${v.replaceAll("_", "-")}` as Extract<
                    keyof Messages,
                    `rules-field-${string}`
                  >,
                )}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("rules-comparison")}
          <select
            value={form.match_type}
            onChange={(e) => setForm({ ...form, match_type: e.target.value })}
          >
            {(["contains", "equals", "starts_with"] as const).map((v) => (
              <option key={v} value={v}>
                {t(
                  `rules-comparison-${v.replaceAll("_", "-")}` as Extract<
                    keyof Messages,
                    `rules-comparison-${string}`
                  >,
                )}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("rules-value")}
          <input
            required
            maxLength={1000}
            value={form.match_value}
            onChange={(e) => setForm({ ...form, match_value: e.target.value })}
          />
        </label>
        <label>
          {t("rules-amount-condition")}
          <select
            value={form.amount_operator}
            onChange={(e) =>
              setForm({
                ...form,
                amount_operator: e.target.value,
                amount_value_minor: null,
                amount_value_to_minor: null,
              })
            }
          >
            {(["any", "gt", "gte", "lt", "lte", "eq", "between"] as const).map(
              (v) => (
                <option key={v} value={v}>
                  {t(`rules-amount-${v}`)}
                </option>
              ),
            )}
          </select>
        </label>
        {form.amount_operator !== "any" && (
          <label>
            {t("rules-amount-minor")}
            <input
              inputMode="numeric"
              pattern="[0-9]+"
              required
              value={form.amount_value_minor ?? ""}
              onChange={(e) =>
                setForm({ ...form, amount_value_minor: e.target.value })
              }
            />
          </label>
        )}
        {form.amount_operator === "between" && (
          <label>
            {t("rules-amount-upper")}
            <input
              inputMode="numeric"
              pattern="[0-9]+"
              required
              value={form.amount_value_to_minor ?? ""}
              onChange={(e) =>
                setForm({ ...form, amount_value_to_minor: e.target.value })
              }
            />
          </label>
        )}
        {report("pnl")}
        {report("cf")}
        <button disabled={busy} type="submit">
          {t("classification-save")}
        </button>{" "}
        <button
          type="button"
          onClick={() => {
            setEditing(undefined);
            setForm(emptyRule());
          }}
        >
          {t("rules-reset")}
        </button>
      </form>
    </section>
  );
}

type Intent = { key: string; id?: string };
type ResultCounts = {
  checked: number;
  matched: number;
  unmatched: number;
  skipped_deleted: number;
  skipped_changed: number;
};
type Job = {
  status: "queued" | "running" | "succeeded" | "failed";
  result: ResultCounts | null;
  error_code: string | null;
};
type Notice =
  | "storage"
  | "lock"
  | "unknown"
  | "forbidden"
  | "missing"
  | "conflict"
  | "capacity"
  | "unavailable"
  | "invalid"
  | "saved-id";
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function parseIntent(text: string | null): Intent | null {
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (
    !record(value) ||
    !uuid(value.key) ||
    (value.id !== undefined && !uuid(value.id))
  )
    throw new Error("storage");
  return {
    key: value.key,
    ...(value.id === undefined ? {} : { id: value.id as string }),
  };
}

function parseJob(value: unknown, id: string): Job {
  if (
    !record(value) ||
    value.id !== id ||
    value.type !== "apply_classification_rules" ||
    !["queued", "running", "succeeded", "failed"].includes(String(value.status))
  )
    throw new Error("invalid");
  const status = value.status as Job["status"];
  if (status === "succeeded") {
    const result = value.result;
    if (
      !record(result) ||
      ![
        "checked",
        "matched",
        "unmatched",
        "skipped_deleted",
        "skipped_changed",
      ].every(
        (k) => Number.isSafeInteger(result[k]) && (result[k] as number) >= 0,
      ) ||
      value.error_code !== null
    )
      throw new Error("invalid");
    return { status, result: result as ResultCounts, error_code: null };
  }
  if (status === "failed") {
    if (
      typeof value.error_code !== "string" ||
      !value.error_code ||
      value.result !== null
    )
      throw new Error("invalid");
    return { status, result: null, error_code: value.error_code };
  }
  if (value.result !== null || value.error_code !== null)
    throw new Error("invalid");
  return { status, result: null, error_code: null };
}

class HttpFailure extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

async function fetchJson(
  path: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) controller.abort();
  const timer = setTimeout(abort, 10000);
  try {
    const response = await fetch(`/api/v1${path}`, {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
      signal: controller.signal,
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok)
      throw new HttpFailure(
        response.status,
        record(body) && typeof body.code === "string" ? body.code : "",
      );
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

function RulesJob({
  t,
  userId,
  sessionId,
  onRevalidate,
  disabled,
}: {
  t: Translate;
  userId: string;
  sessionId: string;
  onRevalidate: () => void;
  disabled: boolean;
}) {
  const storageKey = `holotes-rule-job:${userId}`;
  const [saved, setSaved] = useState<Intent | null>(null);
  const [job, setJob] = useState<Job>();
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState(false);
  const [pollVersion, setPollVersion] = useState(0);
  const [stopped, setStopped] = useState(false);
  const lifetime = useRef(new AbortController());
  const generation = useRef(0);
  const inFlight = useRef(false);
  const latest = useRef({ onRevalidate });
  latest.current = { onRevalidate };
  const headers = {
    "X-Expected-User-Id": userId,
    "X-Expected-Session-Id": sessionId,
  };
  const alive = (version: number) =>
    !lifetime.current.signal.aborted && generation.current === version;

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const storage = (event: StorageEvent) => {
      if (event.key === storageKey) {
        try {
          setSaved(parseIntent(event.newValue));
          setJob(undefined);
          setNotice(undefined);
        } catch {
          setNotice("storage");
        }
      }
    };
    try {
      setSaved(parseIntent(localStorage.getItem(storageKey)));
    } catch {
      setNotice("storage");
    }
    window.addEventListener("storage", storage);
    return () => {
      generation.current++;
      controller.abort();
      window.removeEventListener("storage", storage);
    };
  }, [storageKey]);

  async function locked<T>(operation: () => T): Promise<T> {
    if (!navigator.locks) throw new Error("lock");
    try {
      return await navigator.locks.request(
        `holotes-rule-job:${userId}`,
        { mode: "exclusive", ifAvailable: true },
        (lock) => {
          if (!lock) throw new Error("lock");
          if (lifetime.current.signal.aborted) throw new Error("cancelled");
          return operation();
        },
      );
    } catch (issue) {
      if (
        issue instanceof Error &&
        (issue.message === "storage" || issue.message === "cancelled")
      )
        throw issue;
      throw new Error("lock", { cause: issue });
    }
  }
  function readStored() {
    try {
      return parseIntent(localStorage.getItem(storageKey));
    } catch {
      throw new Error("storage");
    }
  }
  function store(value: Intent | null) {
    try {
      if (value) localStorage.setItem(storageKey, JSON.stringify(value));
      else localStorage.removeItem(storageKey);
      const actual = parseIntent(localStorage.getItem(storageKey));
      if (JSON.stringify(actual) !== JSON.stringify(value)) throw new Error();
    } catch {
      throw new Error("storage");
    }
  }
  function handle(issue: unknown, version: number, submitting: boolean) {
    if (!alive(version)) return;
    if (issue instanceof HttpFailure) {
      if (
        issue.status === 401 ||
        (issue.status === 409 && issue.code === "session_changed")
      ) {
        generation.current++;
        lifetime.current.abort();
        latest.current.onRevalidate();
        return;
      }
      if (issue.status === 403) {
        setJob(undefined);
        setNotice("forbidden");
        latest.current.onRevalidate();
        return;
      }
      if (submitting && issue.status === 408) {
        setNotice("unknown");
        return;
      }
      if (issue.status === 404 && !submitting) {
        setJob(undefined);
        setNotice("missing");
        return;
      }
      if (issue.status === 409) {
        setNotice("conflict");
        return;
      }
      if (issue.status === 429) {
        setNotice("capacity");
        return;
      }
      if (issue.status < 500) {
        setNotice("invalid");
        return;
      }
    }
    if (
      issue instanceof Error &&
      (issue.message === "storage" || issue.message === "lock")
    ) {
      setNotice(issue.message);
      return;
    }
    setNotice(submitting ? "unknown" : "unavailable");
  }

  async function submit() {
    if (inFlight.current) return;
    const previous = saved;
    const terminal =
      !!previous?.id &&
      !!job &&
      (job.status === "succeeded" || job.status === "failed");
    if (previous?.id && !terminal) return;
    if (terminal && !window.confirm(t("rules-job-confirm"))) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(undefined);
    const version = generation.current;
    let sent = false;
    try {
      const pending = await locked<Intent | null>(() => {
        const current = readStored();
        if (
          terminal &&
          (current?.key !== previous?.key || current?.id !== previous?.id)
        )
          return current;
        if (terminal) {
          const next = { key: crypto.randomUUID() };
          store(next);
          return next;
        }
        if (current?.id) return current;
        const intent = current ?? { key: crypto.randomUUID() };
        store(intent);
        return intent;
      });
      if (!alive(version)) return;
      setSaved(pending);
      setJob(undefined);
      if (!pending || pending.id) return;
      const proof = await fetchJson(
        "/auth/csrf",
        { headers },
        lifetime.current.signal,
      );
      if (!alive(version)) return;
      if (
        proof.status !== 200 ||
        !record(proof.body) ||
        typeof proof.body.csrf_token !== "string" ||
        !/^[0-9a-f]{64}$/i.test(proof.body.csrf_token)
      )
        throw new Error("invalid");
      const current = await locked(readStored);
      if (!alive(version)) return;
      if (current?.key !== pending.key || current.id) {
        setSaved(current);
        return;
      }
      sent = true;
      const accepted = await fetchJson(
        "/rules/apply",
        {
          method: "POST",
          headers: {
            ...headers,
            "X-CSRF-Token": proof.body.csrf_token,
            "Idempotency-Key": pending.key,
            "Content-Type": "application/json",
          },
          body: "{}",
        },
        lifetime.current.signal,
      );
      if (!alive(version)) return;
      if (
        accepted.status !== 202 ||
        !record(accepted.body) ||
        !uuid(accepted.body.id)
      )
        throw new Error("invalid");
      const result = { key: pending.key, id: accepted.body.id };
      setSaved(result);
      setStopped(false);
      setPollVersion((n) => n + 1);
      try {
        const current = await locked(() => {
          const value = readStored();
          if (value?.key !== pending.key) return value;
          store(result);
          return result;
        });
        if (!alive(version)) return;
        if (current?.key !== pending.key) {
          setSaved(current);
          setJob(undefined);
        }
      } catch {
        if (alive(version)) setNotice("saved-id");
      }
    } catch (issue) {
      handle(issue, version, sent);
    } finally {
      inFlight.current = false;
      if (alive(version)) setBusy(false);
    }
  }

  useEffect(() => {
    if (!saved?.id) return;
    const id = saved.id;
    const version = generation.current;
    const controller = new AbortController();
    const stop = () => controller.abort();
    lifetime.current.signal.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + 600000;
    const poll = async () => {
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          setStopped(true);
          return;
        }
        const requestController = new AbortController();
        const abort = () => requestController.abort();
        controller.signal.addEventListener("abort", abort, { once: true });
        const requestTimer = setTimeout(abort, Math.min(10000, remaining));
        let response: { status: number; body: unknown };
        try {
          response = await fetchJson(
            `/rules/jobs/${encodeURIComponent(id)}`,
            { headers },
            requestController.signal,
          );
        } finally {
          clearTimeout(requestTimer);
          controller.signal.removeEventListener("abort", abort);
        }
        if (!alive(version) || controller.signal.aborted) return;
        if (response.status !== 200) throw new Error("invalid");
        const value = parseJob(response.body, id);
        setJob(value);
        setNotice((n) => (n === "saved-id" || n === "lock" ? n : undefined));
        if (value.status === "succeeded" || value.status === "failed") {
          setStopped(false);
          return;
        }
        if (Date.now() + 5000 < deadline) timer = setTimeout(poll, 5000);
        else setStopped(true);
      } catch (issue) {
        if (!controller.signal.aborted && alive(version)) {
          handle(issue, version, false);
          setStopped(true);
        }
      }
    };
    void poll();
    return () => {
      controller.abort();
      lifetime.current.signal.removeEventListener("abort", stop);
      if (timer) clearTimeout(timer);
    };
  }, [saved?.id, pollVersion]);

  async function reset() {
    if (!saved || !window.confirm(t("rules-job-reset-confirm"))) return;
    const version = generation.current;
    try {
      const current = await locked(() => {
        const value = readStored();
        if (value?.key === saved.key && value.id === saved.id) {
          store(null);
          return null;
        }
        return value;
      });
      if (alive(version)) {
        setSaved(current);
        setJob(undefined);
        setNotice(undefined);
        setStopped(false);
      }
    } catch (issue) {
      handle(issue, version, false);
    }
  }
  const failureKeys = {
    conflict: "rules-job-failure-conflict",
    permission_revoked: "rules-job-failure-permission",
    capacity: "rules-job-failure-capacity",
    deadline: "rules-job-failure-deadline",
    unavailable: "rules-job-failure-unavailable",
  } as const;
  const failure =
    job?.error_code && Object.hasOwn(failureKeys, job.error_code)
      ? failureKeys[job.error_code as keyof typeof failureKeys]
      : "rules-job-failure-unavailable";
  return (
    <div>
      <button
        type="button"
        disabled={
          disabled ||
          busy ||
          (!!saved?.id &&
            (!job || job.status === "queued" || job.status === "running"))
        }
        onClick={() => void submit()}
      >
        {t(saved && !saved.id ? "rules-job-retry" : "rules-apply")}
      </button>
      {notice && <p role="alert">{t(`rules-job-notice-${notice}`)}</p>}
      {job && (
        <div role="status">
          <p>{t(`rules-job-${job.status}`)}</p>
          {job.status === "failed" && <p>{t(failure)}</p>}
          {job.status === "succeeded" && job.result && (
            <>
              <p>
                {t("rules-result", {
                  checked: String(job.result.checked),
                  matched: String(job.result.matched),
                  unmatched: String(job.result.unmatched),
                })}
              </p>
              <p>
                {t("rules-job-skipped", {
                  deleted: String(job.result.skipped_deleted),
                  changed: String(job.result.skipped_changed),
                })}
              </p>
            </>
          )}
        </div>
      )}
      {stopped && (
        <div>
          <p role="status">{t("rules-job-poll-stopped")}</p>
          <button
            type="button"
            onClick={() => {
              setStopped(false);
              setPollVersion((n) => n + 1);
            }}
          >
            {t("rules-job-refresh")}
          </button>
        </div>
      )}
      {(notice === "missing" || notice === "conflict") && (
        <button type="button" disabled={busy} onClick={() => void reset()}>
          {t("rules-job-reset-intent")}
        </button>
      )}
    </div>
  );
}
