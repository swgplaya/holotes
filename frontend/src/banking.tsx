// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { ApiError, read, upload, write } from "./api";
import { ErrorMessage } from "./error-message";
import { formatMoney, type Money, type Translate } from "./format";

type Props = {
  t: Translate;
  locale: string;
  onError: (error: unknown) => void;
};

type BankRow = {
  id?: string;
  source_hash: string;
  posted_at: string;
  account_number: string;
  payment_number: string;
  counterparty_name: string;
  counterparty_inn: string;
  description: string;
  payment_purpose: string;
  signed_amount_kopecks: string;
  amount?: Money;
};

type Diagnostic = { code: string; row: number; count: number };
type Result = {
  id: string;
  received: number;
  inserted: number;
  duplicates: number;
};
type Preview = {
  id: string;
  name: string;
  sha256: string;
  size: number;
  parser_version: number;
  raw_rows: number;
  received: number;
  warnings: Diagnostic[];
  errors: Diagnostic[];
  rows: BankRow[];
};
type Batch = Result & {
  imported_at: string;
  name: string;
  warnings: Diagnostic[];
};
type Page<T> = { total: number; items: T[] };
type Transactions = Page<BankRow> & {
  income: Money;
  expense: Money;
  net: Money;
  balance: Money;
};

function usePage<T>(path: string, version: number, onError: Props["onError"]) {
  const [state, setState] = useState<{
    key?: string;
    value?: T;
    error?: unknown;
  }>({});
  const key = `${path}\n${version}`;
  const handle = useRef(onError);
  useEffect(() => {
    handle.current = onError;
  }, [onError]);
  useEffect(() => {
    const controller = new AbortController();
    setState({});
    read<T>(path, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setState({ key, value });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setState({ key, error });
          handle.current(error);
        }
      },
    );
    return () => controller.abort();
  }, [path, key]);
  return state.key === key ? state : {};
}

function Status({
  t,
  error,
  ready,
  empty,
  emptyKey = "bank-empty",
}: {
  t: Translate;
  error?: unknown;
  ready: boolean;
  empty: boolean;
  emptyKey?: "bank-empty" | "bank-history-empty";
}) {
  if (error) return <ErrorMessage t={t} error={error} />;
  if (!ready) return <p role="status">{t("app-loading")}</p>;
  if (empty) return <p>{t(emptyKey)}</p>;
  return null;
}

function formatBusinessDate(value: string, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(value.slice(0, 10) + "T00:00:00Z"));
}

function Entries({
  rows,
  t,
  locale,
  variant = "operations",
}: {
  rows: BankRow[];
  t: Translate;
  locale: string;
  variant?: "operations" | "preview" | "batch";
}) {
  if (!rows.length) return null;
  return (
    <>
      <div
        className={`table-scroll bank-table bank-entries bank-entries-${variant}`}
        role="region"
        aria-label={t("bank-rows")}
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">{t("bank-date")}</th>
              <th scope="col">{t("bank-document")}</th>
              <th scope="col">{t("bank-counterparty")}</th>
              <th scope="col">{t("bank-purpose")}</th>
              <th scope="col" className="bank-number">
                {t("bank-amount")}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const purpose = row.payment_purpose || row.description;
              return (
                <tr key={row.id ?? row.source_hash}>
                  <td>{formatBusinessDate(row.posted_at, locale)}</td>
                  <td className="bank-requisites">
                    {row.payment_number || "—"}
                    <small>{row.account_number}</small>
                  </td>
                  <td>
                    {row.counterparty_name || "—"}
                    <small className="bank-requisites">
                      {row.counterparty_inn}
                    </small>
                  </td>
                  <td className="bank-purpose">
                    {purpose ? (
                      <details>
                        <summary>
                          <span className="bank-excerpt">{purpose}</span>
                          <span className="bank-detail-label">
                            {t("bank-details")}
                          </span>
                        </summary>
                        <p>{purpose}</p>
                      </details>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="bank-number">
                    <RowAmount row={row} locale={locale} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <ul
        className={`bank-card-list bank-card-list-${variant}`}
        aria-label={t("bank-rows")}
      >
        {rows.map((row) => {
          const purpose = row.payment_purpose || row.description;
          return (
            <li key={row.id ?? row.source_hash}>
              <div className="bank-card-meta">
                <time dateTime={row.posted_at}>
                  {formatBusinessDate(row.posted_at, locale)}
                </time>
                <RowAmount row={row} locale={locale} />
              </div>
              <strong>{row.counterparty_name || "—"}</strong>
              {purpose && <span className="bank-excerpt">{purpose}</span>}
              <details>
                <summary>{t("bank-details")}</summary>
                <dl>
                  <dt>{t("bank-document")}</dt>
                  <dd className="bank-requisites">
                    {[row.payment_number, row.account_number]
                      .filter(Boolean)
                      .join(" · ") || "—"}
                  </dd>
                  <dt>{t("bank-inn")}</dt>
                  <dd className="bank-requisites">
                    {row.counterparty_inn || "—"}
                  </dd>
                  <dt>{t("bank-purpose")}</dt>
                  <dd>{purpose || "—"}</dd>
                </dl>
              </details>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function RowAmount({ row, locale }: { row: BankRow; locale: string }) {
  const amount = row.amount ?? {
    minor_units: row.signed_amount_kopecks,
    currency: "RUB",
  };
  const color = amount.minor_units.startsWith("-")
    ? "bank-expense"
    : amount.minor_units !== "0"
      ? "bank-income"
      : "";
  return (
    <span className={`bank-amount ${color}`}>
      {formatMoney(amount, locale)}
    </span>
  );
}

function Pagination({
  t,
  page,
  size,
  total,
  onPage,
}: {
  t: Translate;
  page: number;
  size: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const max = Math.max(1, Math.ceil(total / size));
  return (
    <div className="bank-controls">
      <button
        type="button"
        className="secondary"
        disabled={page === 1}
        onClick={() => onPage(page - 1)}
      >
        {t("bank-previous")}
      </button>
      <span role="status">
        {t("bank-page-info", {
          page: String(page),
          max: String(max),
          first: String(total === 0 ? 0 : (page - 1) * size + 1),
          last: String(Math.min(page * size, total)),
          total: String(total),
        })}
      </span>
      <button
        type="button"
        className="secondary"
        disabled={page >= max}
        onClick={() => onPage(page + 1)}
      >
        {t("bank-next")}
      </button>
    </div>
  );
}

export function Operations({ t, locale, onError }: Props) {
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(50);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [version, setVersion] = useState(0);
  const params = new URLSearchParams({
    page: String(page),
    size: String(size),
  });
  if (start) params.set("start", start);
  if (end) params.set("end", end);
  const { value, error } = usePage<Transactions>(
    "/transactions?" + params,
    version,
    onError,
  );
  const totals = [
    ["bank-income", value?.income, "bank-income"],
    ["bank-expense", value?.expense, "bank-expense"],
    ["bank-net", value?.net, ""],
    ["bank-balance", value?.balance, ""],
  ] as const;
  return (
    <div className="bank-operations">
      <section className="bank-kpis" aria-label={t("bank-totals")}>
        {totals.map(([key, amount, color]) => {
          const label = amount ? formatMoney(amount, locale) : "—";
          return (
            <div key={key} className="panel bank-kpi">
              <h2>{t(key)}</h2>
              <strong
                className={color}
                style={
                  {
                    "--amount-length": Array.from(label).length,
                  } as CSSProperties
                }
              >
                {label}
              </strong>
              {key === "bank-balance" && (
                <small>{t("bank-balance-note")}</small>
              )}
            </div>
          );
        })}
      </section>
      <section className="panel bank-panel">
        <div className="bank-controls">
          <label>
            {t("bank-from")}
            <input
              type="date"
              value={start}
              onChange={(event) => {
                setStart(event.target.value);
                setPage(1);
              }}
            />
          </label>
          <label>
            {t("bank-to")}
            <input
              type="date"
              value={end}
              onChange={(event) => {
                setEnd(event.target.value);
                setPage(1);
              }}
            />
          </label>
          <label>
            {t("bank-page-size")}
            <select
              value={size}
              onChange={(event) => {
                setSize(Number(event.target.value));
                setPage(1);
              }}
            >
              {[25, 50, 100, 250].map((size) => (
                <option key={size}>{size}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setStart("");
              setEnd("");
              setPage(1);
              setVersion((previous) => previous + 1);
            }}
          >
            {t("bank-reset-filters")}
          </button>
        </div>
        <Status
          t={t}
          error={error}
          ready={!!value}
          empty={value?.total === 0}
        />
        {value && (
          <>
            <Entries t={t} locale={locale} rows={value.items} />
            <Pagination
              t={t}
              page={page}
              size={size}
              total={value.total}
              onPage={setPage}
            />
          </>
        )}
      </section>
    </div>
  );
}

const diagnostics = {
  file_too_large: "errors-file-too-large",
  encoding_invalid: "bank-error-encoding",
  csv_invalid: "bank-error-csv",
  headers_invalid: "bank-error-headers",
  currency_missing: "bank-error-currency-missing",
  currency_unsupported: "bank-error-currency-unsupported",
  posted_date_invalid: "bank-error-posted-date",
  transaction_date_invalid: "bank-error-transaction-date",
  amount_overflow: "errors-amount-overflow",
  amount_invalid: "bank-error-amount",
  direction_invalid: "bank-error-direction",
  row_limit: "bank-error-row-limit",
  field_limit: "bank-error-field-limit",
  statement_empty: "bank-error-empty",
} as const;

function Diagnostics({ items, t }: { items: Diagnostic[]; t: Translate }) {
  if (!items.length) return null;
  return (
    <ul className="bank-diagnostics">
      {items.map(({ code, row, count }, index) => {
        const message =
          code === "duplicate_rows"
            ? t("bank-warning-duplicate", { count: String(count) })
            : code === "scientific_account"
              ? t("bank-warning-account")
              : code === "scientific_inn"
                ? t("bank-warning-inn")
                : t(
                    diagnostics[code as keyof typeof diagnostics] ??
                      "errors-invalid",
                  );
        return (
          <li key={index}>
            {row > 0
              ? t("bank-diagnostic-row", { row: String(row), message })
              : message}
          </li>
        );
      })}
    </ul>
  );
}

function BatchEntries({
  batch,
  t,
  locale,
  onError,
}: Props & { batch: string }) {
  const [page, setPage] = useState(1);
  const { value, error } = usePage<Transactions>(
    `/imports/${batch}/transactions?page=${page}`,
    0,
    onError,
  );
  return (
    <>
      <Status t={t} error={error} ready={!!value} empty={value?.total === 0} />
      {value && (
        <>
          <Entries t={t} locale={locale} rows={value.items} variant="batch" />
          <Pagination
            t={t}
            page={page}
            size={50}
            total={value.total}
            onPage={setPage}
          />
        </>
      )}
    </>
  );
}

type ImportCommand = { previewId: string; key: string };

function storedCommand(storageKey: string): ImportCommand | undefined {
  try {
    const stored = sessionStorage.getItem(storageKey);
    const match = /^([a-f0-9-]{36}):([a-f0-9-]{36})$/i.exec(stored ?? "");
    const previewId = match?.[1];
    const key = match?.[2];
    if (previewId && key) return { previewId, key };
  } catch {
    // Saving a command before sending it is checked separately.
  }
}

export function Imports({
  t,
  locale,
  onError,
  admin,
  userId,
  onOperations,
}: Props & { admin: boolean; userId: string; onOperations: () => void }) {
  const storageKey = `holotes-import-command:${userId}`;
  const [pending, setPending] = useState(() => storedCommand(storageKey));
  const [preview, setPreview] = useState<Preview>();
  const [result, setResult] = useState<Result>();
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<unknown>();
  const [version, setVersion] = useState(0);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Batch>();
  const [removal, setRemoval] = useState<{ path: string; key: string }>();
  const uploadInput = useRef<HTMLInputElement>(null);
  const browseButton = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const batches = usePage<Page<Batch>>(
    `/imports?page=${page}`,
    version,
    onError,
  );
  useEffect(() => {
    if (removal && !dialog.current?.open) dialog.current?.showModal();
  }, [removal]);

  async function run(task: () => Promise<void>) {
    setError(undefined);
    setBusy(true);
    try {
      await task();
    } catch (error) {
      setError(error);
      onError(error);
    } finally {
      setBusy(false);
    }
  }
  function choose(candidate?: File) {
    setFile(candidate);
    setPreview(undefined);
    setResult(undefined);
    setError(undefined);
  }
  function refreshBatches() {
    setPage(1);
    setVersion((version) => version + 1);
  }
  function confirm() {
    const command =
      pending ??
      (preview && {
        previewId: preview.id,
        key: crypto.randomUUID(),
      });
    if (!command) return;
    void run(async () => {
      try {
        sessionStorage.setItem(
          storageKey,
          `${command.previewId}:${command.key}`,
        );
      } catch {
        throw new ApiError(400, "import_storage_unavailable");
      }
      setPending(command);
      let accepted: Result;
      try {
        accepted = await write<Result>(
          "POST",
          `/imports/previews/${command.previewId}/confirm`,
          undefined,
          command.key,
        );
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          sessionStorage.removeItem(storageKey);
          setPending(undefined);
          setPreview(undefined);
        }
        throw error;
      }
      sessionStorage.removeItem(storageKey);
      setPending(undefined);
      setPreview(undefined);
      setResult(accepted);
      refreshBatches();
    });
  }
  return (
    <>
      <section className="panel bank-panel">
        <h2>{t("bank-upload")}</h2>
        {!pending && !preview && !result && (
          <form
            className="bank-upload"
            onSubmit={(event) => {
              event.preventDefault();
              if (file)
                void run(async () => {
                  setPreview(undefined);
                  setResult(undefined);
                  const next = await upload<Preview>(file);
                  setPreview(next);
                });
            }}
          >
            <div
              className={dragging ? "bank-drop bank-drop-active" : "bank-drop"}
              onDragOver={(event) => {
                event.preventDefault();
                if (!busy) setDragging(true);
              }}
              onDragLeave={(event) => {
                if (
                  !event.currentTarget.contains(
                    event.relatedTarget as Node | null,
                  )
                )
                  setDragging(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                setDragging(false);
                if (!busy) choose(event.dataTransfer.files[0]);
              }}
            >
              <p>{t("bank-choose-file")}</p>
              <small>{t("bank-upload-format")}</small>
              <div>
                <button
                  ref={browseButton}
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => uploadInput.current?.click()}
                >
                  {t("bank-browse-file")}
                </button>
                <input
                  ref={uploadInput}
                  type="file"
                  accept=".csv,text/csv"
                  aria-label={t("bank-browse-file")}
                  hidden
                  disabled={busy}
                  onChange={(event) => choose(event.target.files?.[0])}
                />
              </div>
              {file && (
                <p className="bank-filename">
                  {t("bank-file-selected", { name: file.name })}
                </p>
              )}
            </div>
            <button
              type="submit"
              className="primary bank-upload-action"
              disabled={!file || busy}
            >
              {t("bank-preview")}
            </button>
          </form>
        )}
        {busy && <p role="status">{t("app-loading")}</p>}
        {!removal && <ErrorMessage error={error} t={t} />}
        {pending && !preview && (
          <div className="bank-preview">
            <p>{t("bank-resume")}</p>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={confirm}
            >
              {t("bank-retry")}
            </button>
          </div>
        )}
        {preview && (
          <div className="bank-preview">
            <h3>{t("bank-preview")}</h3>
            <p className="bank-filename">{preview.name}</p>
            <p>
              {t("bank-preview-count", {
                raw: String(preview.raw_rows),
                count: String(preview.received),
                shown: String(preview.rows.length),
              })}
            </p>
            <div className="bank-controls bank-preview-actions">
              <button
                type="button"
                className="primary"
                disabled={busy || preview.errors.length > 0}
                onClick={confirm}
              >
                {t(pending ? "bank-retry" : "bank-confirm")}
              </button>
              {!pending && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => choose()}
                >
                  {t("bank-next-file")}
                </button>
              )}
              <span role="status">
                {t(
                  preview.errors.length
                    ? "bank-validation-failed"
                    : preview.warnings.length
                      ? "bank-validation-warnings"
                      : "bank-validation-ok",
                )}
              </span>
            </div>
            <details>
              <summary>{t("bank-technical")}</summary>
              <p>
                {t("bank-file-meta", {
                  bytes: String(preview.size),
                  version: String(preview.parser_version),
                })}
              </p>
              <p className="bank-hash">
                {t("bank-hash", { hash: preview.sha256 })}
              </p>
            </details>
            <Diagnostics
              items={[...preview.errors, ...preview.warnings]}
              t={t}
            />
            <Entries
              rows={preview.rows}
              t={t}
              locale={locale}
              variant="preview"
            />
          </div>
        )}
        {result && (
          <div className="bank-preview">
            <p role="status">
              {t("bank-import-result", {
                received: String(result.received),
                inserted: String(result.inserted),
                duplicates: String(result.duplicates),
              })}
            </p>
            <div className="bank-controls">
              <button type="button" className="primary" onClick={onOperations}>
                {t("bank-go-operations")}
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  choose();
                  requestAnimationFrame(() => browseButton.current?.focus());
                }}
              >
                {t("bank-next-file")}
              </button>
            </div>
          </div>
        )}
      </section>
      <section className="panel bank-panel">
        <h2>{t("bank-history")}</h2>
        <Status
          t={t}
          ready={!!batches.value}
          emptyKey="bank-history-empty"
          error={batches.error}
          empty={batches.value?.total === 0}
        />
        {batches.value && batches.value.total > 0 && (
          <>
            <div className="table-scroll bank-table bank-history">
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t("bank-file")}</th>
                    <th scope="col">{t("bank-import-date")}</th>
                    <th scope="col">{t("bank-received")}</th>
                    <th scope="col">{t("bank-inserted")}</th>
                    <th scope="col">{t("bank-duplicates")}</th>
                    <th scope="col">{t("bank-actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {batches.value.items.map((row) => (
                    <tr key={row.id}>
                      <td className="bank-filename">{row.name}</td>
                      <td>
                        {new Intl.DateTimeFormat(locale, {
                          dateStyle: "medium",
                          timeStyle: "short",
                        }).format(new Date(row.imported_at))}
                      </td>
                      <td className="bank-number">
                        <span className="bank-history-label">
                          {t("bank-received")}{" "}
                        </span>
                        {row.received}
                      </td>
                      <td className="bank-number">
                        <span className="bank-history-label">
                          {t("bank-inserted")}{" "}
                        </span>
                        {row.inserted}
                      </td>
                      <td className="bank-number">
                        <span className="bank-history-label">
                          {t("bank-duplicates")}{" "}
                        </span>
                        {row.duplicates}
                      </td>
                      <td>
                        <div className="bank-row-actions">
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => setSelected(row)}
                          >
                            {t("bank-show-batch")}
                          </button>
                          <a
                            className="secondary bank-download"
                            href={`/api/v1/imports/${row.id}/original`}
                            download
                          >
                            {t("bank-download")}
                          </a>
                          {admin && (
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() =>
                                setRemoval({
                                  path: `/imports/${row.id}`,
                                  key: crypto.randomUUID(),
                                })
                              }
                            >
                              {t("bank-delete-batch")}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination
              t={t}
              page={page}
              size={50}
              total={batches.value.total}
              onPage={setPage}
            />
          </>
        )}
      </section>
      {selected && (
        <section className="panel bank-panel">
          <h2>{t("bank-batch-title", { name: selected.name })}</h2>
          <button
            type="button"
            className="secondary"
            onClick={() => setSelected(undefined)}
          >
            {t("bank-close")}
          </button>
          <Diagnostics items={selected.warnings} t={t} />
          <BatchEntries
            key={selected.id}
            batch={selected.id}
            {...{ t, locale, onError }}
          />
        </section>
      )}
      {admin && (
        <section className="panel bank-danger">
          <h2>{t("bank-danger-title")}</h2>
          <p>{t("bank-danger-summary")}</p>
          <div className="bank-controls">
            <button
              type="button"
              className="bank-danger-action"
              disabled={busy}
              onClick={() =>
                setRemoval({
                  path: "/transactions/unlinked",
                  key: crypto.randomUUID(),
                })
              }
            >
              {t("bank-delete-unlinked")}
            </button>
            <button
              type="button"
              className="bank-danger-action"
              disabled={busy}
              onClick={() =>
                setRemoval({
                  path: "/transactions/all",
                  key: crypto.randomUUID(),
                })
              }
            >
              {t("bank-clear")}
            </button>
          </div>
        </section>
      )}
      <dialog
        ref={dialog}
        onClose={() => setRemoval(undefined)}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <h2>{t("bank-delete-title")}</h2>
        <p>
          {t(
            removal?.path === "/transactions/all"
              ? "bank-clear-confirm"
              : removal?.path === "/transactions/unlinked"
                ? "bank-unlinked-confirm"
                : "bank-batch-confirm",
          )}
        </p>
        <ErrorMessage error={error} t={t} />
        <div className="bank-controls">
          <button
            type="button"
            className="secondary"
            autoFocus
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            {t("bank-close")}
          </button>
          <button
            type="button"
            className="bank-danger-action"
            disabled={busy || !removal}
            onClick={() => {
              if (removal)
                void run(async () => {
                  await write("DELETE", removal.path, undefined, removal.key);
                  setSelected(undefined);
                  dialog.current?.close();
                  refreshBatches();
                });
            }}
          >
            {t("bank-delete-title")}
          </button>
        </div>
      </dialog>
    </>
  );
}
