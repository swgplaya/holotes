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

export function Operations({
  t,
  locale,
  onError,
  bankVersion,
}: Props & { bankVersion: number }) {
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
    version + bankVersion,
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
  sessionId,
  onRevalidate,
  onOperations,
  bankVersion,
  onClearSuccess,
}: Props & {
  admin: boolean;
  userId: string;
  sessionId: string;
  onRevalidate: () => void;
  onOperations: () => void;
  bankVersion: number;
  onClearSuccess: () => void;
}) {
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
    version + bankVersion,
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
            <ClearBankJob
              t={t}
              userId={userId}
              sessionId={sessionId}
              disabled={busy}
              onRevalidate={onRevalidate}
              onSuccess={() => {
                setSelected(undefined);
                onClearSuccess();
              }}
            />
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
            removal?.path === "/transactions/unlinked"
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

type ClearIntent = { key: string; revision: string; id?: string };
type ClearResult = { batches: number; transactions: number };
type ClearJob = {
  status: "queued" | "running" | "succeeded" | "failed";
  result: ClearResult | null;
  error: "conflict" | "permission_revoked" | "deadline" | "unavailable" | null;
};
type ClearNotice =
  | "storage"
  | "lock"
  | "unknown"
  | "forbidden"
  | "csrf"
  | "missing"
  | "conflict"
  | "capacity"
  | "unavailable"
  | "invalid"
  | "saved-id";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isUuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const isRevision = (value: unknown): value is string =>
  typeof value === "string" &&
  /^(0|[1-9][0-9]*)$/.test(value) &&
  (value.length < 19 ||
    (value.length === 19 && value <= "9223372036854775807"));

function parseClearIntent(text: string | null): ClearIntent | null {
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    !isUuid(value.key) ||
    !isRevision(value.revision) ||
    (value.id !== undefined && !isUuid(value.id))
  )
    throw new Error("storage");
  return {
    key: value.key,
    revision: value.revision,
    ...(typeof value.id === "string" ? { id: value.id } : {}),
  };
}

function clearResult(value: unknown): ClearResult {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.batches) ||
    !Number.isSafeInteger(value.transactions) ||
    (value.batches as number) < 0 ||
    (value.transactions as number) < 0
  )
    throw new Error("invalid");
  return {
    batches: value.batches as number,
    transactions: value.transactions as number,
  };
}

function parseClearJob(value: unknown, id: string): ClearJob {
  if (
    !isRecord(value) ||
    value.id !== id ||
    value.type !== "clear_bank" ||
    !["queued", "running", "succeeded", "failed"].includes(String(value.status))
  )
    throw new Error("invalid");
  const status = value.status as ClearJob["status"];
  if (status === "succeeded") {
    if (value.error_code !== null) throw new Error("invalid");
    return { status, result: clearResult(value.result), error: null };
  }
  if (status === "failed") {
    if (
      value.result !== null ||
      !["conflict", "permission_revoked", "deadline", "unavailable"].includes(
        String(value.error_code),
      )
    )
      throw new Error("invalid");
    return {
      status,
      result: null,
      error: value.error_code as ClearJob["error"],
    };
  }
  if (value.result !== null || value.error_code !== null)
    throw new Error("invalid");
  return { status, result: null, error: null };
}

class ClearHttpError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

async function clearFetch(
  path: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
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
      throw new ClearHttpError(
        response.status,
        isRecord(body) && typeof body.code === "string" ? body.code : "",
      );
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

function ClearBankJob({
  t,
  userId,
  sessionId,
  disabled,
  onRevalidate,
  onSuccess,
}: {
  t: Translate;
  userId: string;
  sessionId: string;
  disabled: boolean;
  onRevalidate: () => void;
  onSuccess: () => void;
}) {
  const storageKey = `holotes-clear-bank-job:${userId}`;
  const [saved, setSaved] = useState<ClearIntent | null>(null);
  const savedRef = useRef<ClearIntent | null>(null);
  savedRef.current = saved;
  const [job, setJob] = useState<ClearJob>();
  const [notice, setNotice] = useState<ClearNotice>();
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [scope, setScope] = useState<string>();
  const [stopped, setStopped] = useState(false);
  const [pollVersion, setPollVersion] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const lifetime = useRef(new AbortController());
  const generation = useRef(0);
  const inFlight = useRef(false);
  const latest = useRef({ onRevalidate, onSuccess });
  latest.current = { onRevalidate, onSuccess };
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
      if (event.key !== storageKey) return;
      try {
        const current = parseClearIntent(localStorage.getItem(storageKey));
        const previous = savedRef.current;
        if (
          current?.key === previous?.key &&
          current?.revision === previous?.revision &&
          current?.id === previous?.id
        )
          return;
        generation.current++;
        savedRef.current = current;
        setSaved(current);
        setJob(undefined);
        setNotice(undefined);
        setStopped(false);
        setBusy(false);
        dialog.current?.close();
      } catch {
        setNotice("storage");
      }
    };
    try {
      setSaved(parseClearIntent(localStorage.getItem(storageKey)));
    } catch {
      setNotice("storage");
    }
    setReady(true);
    window.addEventListener("storage", storage);
    return () => {
      generation.current++;
      controller.abort();
      window.removeEventListener("storage", storage);
    };
  }, [storageKey, sessionId]);

  useEffect(() => {
    if (scope !== undefined && !dialog.current?.open)
      dialog.current?.showModal();
  }, [scope]);

  async function locked<T>(operation: () => T): Promise<T> {
    if (!navigator.locks) throw new Error("lock");
    try {
      return await navigator.locks.request(
        storageKey,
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
  function readStored(): ClearIntent | null {
    try {
      return parseClearIntent(localStorage.getItem(storageKey));
    } catch {
      throw new Error("storage");
    }
  }
  function store(value: ClearIntent | null) {
    try {
      if (value) localStorage.setItem(storageKey, JSON.stringify(value));
      else localStorage.removeItem(storageKey);
      if (JSON.stringify(readStored()) !== JSON.stringify(value))
        throw new Error("storage");
    } catch {
      throw new Error("storage");
    }
  }
  function handle(issue: unknown, version: number, sent: boolean) {
    if (!alive(version)) return;
    if (issue instanceof ClearHttpError) {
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
        if (issue.code === "csrf_rejected") {
          setNotice("csrf");
          return;
        }
        setNotice("forbidden");
        latest.current.onRevalidate();
        return;
      }
      if (issue.status === 404 && !sent) {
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
      if (issue.status < 500 && issue.status !== 408) {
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
    setNotice(sent ? "unknown" : "unavailable");
  }

  async function openConfirmation() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(undefined);
    const version = generation.current;
    try {
      const current = await locked(readStored);
      if (!alive(version)) return;
      if (
        current &&
        (!saved ||
          current.key !== saved.key ||
          current.revision !== saved.revision ||
          current.id !== saved.id ||
          !job ||
          (job.status !== "succeeded" && job.status !== "failed"))
      ) {
        setSaved(current);
        return;
      }
      const response = await clearFetch(
        "/transactions/clear-scope",
        { headers },
        lifetime.current.signal,
      );
      if (!alive(version)) return;
      if (
        response.status !== 200 ||
        !isRecord(response.body) ||
        !isRevision(response.body.import_revision)
      )
        throw new Error("invalid");
      setScope(response.body.import_revision);
    } catch (issue) {
      handle(issue, version, false);
    } finally {
      inFlight.current = false;
      if (alive(version)) setBusy(false);
    }
  }

  async function submit(confirmedRevision?: string, retry?: ClearIntent) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(undefined);
    const version = generation.current;
    let sent = false;
    let created = false;
    let intent: ClearIntent | null = null;
    try {
      intent = await locked(() => {
        const current = readStored();
        if (confirmedRevision !== undefined) {
          if (
            current &&
            (current.key !== saved?.key ||
              current.revision !== saved.revision ||
              current.id !== saved.id ||
              !job ||
              (job.status !== "succeeded" && job.status !== "failed"))
          )
            return current;
          const next = {
            key: crypto.randomUUID(),
            revision: confirmedRevision,
          };
          store(next);
          created = true;
          return next;
        }
        return current;
      });
      if (!alive(version)) return;
      setSaved(intent);
      setScope(undefined);
      dialog.current?.close();
      if (
        !intent ||
        intent.id ||
        (confirmedRevision !== undefined && !created) ||
        (retry &&
          (intent.key !== retry.key ||
            intent.revision !== retry.revision ||
            intent.id !== retry.id))
      )
        return;
      setJob(undefined);
      const proof = await clearFetch(
        "/auth/csrf",
        { headers },
        lifetime.current.signal,
      );
      if (!alive(version)) return;
      if (
        proof.status !== 200 ||
        !isRecord(proof.body) ||
        typeof proof.body.csrf_token !== "string" ||
        !/^[0-9a-f]{64}$/i.test(proof.body.csrf_token)
      )
        throw new Error("invalid");
      const pending = intent;
      const current = await locked(readStored);
      if (!alive(version)) return;
      if (
        current?.key !== pending.key ||
        current.revision !== pending.revision ||
        current.id
      ) {
        setSaved(current);
        return;
      }
      sent = true;
      const accepted = await clearFetch(
        "/transactions/all",
        {
          method: "DELETE",
          headers: {
            ...headers,
            "X-CSRF-Token": proof.body.csrf_token,
            "Idempotency-Key": pending.key,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ import_revision: pending.revision }),
        },
        lifetime.current.signal,
      );
      if (!alive(version)) return;
      if (accepted.status === 200) {
        const result = clearResult(accepted.body);
        const current = await locked(() => {
          const value = readStored();
          if (
            value?.key === pending.key &&
            value.revision === pending.revision &&
            !value.id
          ) {
            store(null);
            return null;
          }
          return value;
        });
        if (!alive(version)) return;
        setSaved(current);
        if (!current) {
          setJob({ status: "succeeded", result, error: null });
          latest.current.onSuccess();
        }
        return;
      }
      if (
        accepted.status !== 202 ||
        !isRecord(accepted.body) ||
        !isUuid(accepted.body.id)
      )
        throw new Error("invalid");
      const result = { ...pending, id: accepted.body.id };
      savedRef.current = result;
      setSaved(result);
      setStopped(false);
      setPollVersion((n) => n + 1);
      try {
        const current = await locked(() => {
          const value = readStored();
          if (value?.key !== pending.key || value.revision !== pending.revision)
            return value;
          store(result);
          return result;
        });
        if (alive(version) && current?.key !== pending.key) {
          setSaved(current);
          setJob(undefined);
        }
      } catch {
        if (alive(version)) setNotice("saved-id");
      }
    } catch (issue) {
      if (
        issue instanceof ClearHttpError &&
        issue.status === 409 &&
        issue.code !== "session_changed" &&
        intent &&
        !intent.id
      ) {
        try {
          const failed = intent;
          const current = await locked(() => {
            const value = readStored();
            if (
              value?.key === failed.key &&
              value.revision === failed.revision &&
              !value.id
            ) {
              store(null);
              return null;
            }
            return value;
          });
          if (alive(version)) {
            setSaved(current);
            setJob(undefined);
          }
        } catch (storageIssue) {
          handle(storageIssue, version, false);
          return;
        }
      }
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
          response = await clearFetch(
            `/transactions/clear-jobs/${encodeURIComponent(id)}`,
            { headers },
            requestController.signal,
          );
        } finally {
          clearTimeout(requestTimer);
          controller.signal.removeEventListener("abort", abort);
        }
        if (!alive(version) || controller.signal.aborted) return;
        if (response.status !== 200) throw new Error("invalid");
        const value = parseClearJob(response.body, id);
        setJob(value);
        setNotice((n) => (n === "saved-id" || n === "lock" ? n : undefined));
        if (value.status === "succeeded" || value.status === "failed") {
          setStopped(false);
          if (value.status === "succeeded") latest.current.onSuccess();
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
  }, [saved?.id, saved?.key, saved?.revision, pollVersion]);

  const failureKeys = {
    conflict: "bank-clear-failure-conflict",
    permission_revoked: "bank-clear-failure-permission-revoked",
    deadline: "bank-clear-failure-deadline",
    unavailable: "bank-clear-failure-unavailable",
  } as const;
  const terminal = job?.status === "succeeded" || job?.status === "failed";
  const active = !!saved?.id && !terminal;
  return (
    <div>
      <button
        type="button"
        className="bank-danger-action"
        disabled={disabled || busy || !ready || active || notice === "storage"}
        onClick={() =>
          saved && !saved.id
            ? void submit(undefined, saved)
            : void openConfirmation()
        }
      >
        {t(saved && !saved.id ? "bank-clear-retry" : "bank-clear")}
      </button>
      {notice && <p role="alert">{t(`bank-clear-notice-${notice}`)}</p>}
      {job && (
        <div role="status">
          <p>{t(`bank-clear-status-${job.status}`)}</p>
          {job.status === "failed" && job.error && (
            <p>{t(failureKeys[job.error])}</p>
          )}
          {job.status === "succeeded" && job.result && (
            <p>
              {t("bank-clear-result", {
                batches: String(job.result.batches),
                transactions: String(job.result.transactions),
              })}
            </p>
          )}
        </div>
      )}
      {stopped && (
        <div>
          <p role="status">{t("bank-clear-poll-stopped")}</p>
          <button
            type="button"
            onClick={() => {
              setStopped(false);
              setPollVersion((n) => n + 1);
            }}
          >
            {t("bank-clear-refresh")}
          </button>
        </div>
      )}
      <dialog
        ref={dialog}
        onClose={() => setScope(undefined)}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <h2>{t("bank-delete-title")}</h2>
        <p>{t("bank-clear-confirm")}</p>
        <p>{t("bank-clear-revision-warning")}</p>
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
            disabled={busy || scope === undefined}
            onClick={() => {
              if (scope !== undefined) void submit(scope);
            }}
          >
            {t("bank-delete-title")}
          </button>
        </div>
      </dialog>
    </div>
  );
}
