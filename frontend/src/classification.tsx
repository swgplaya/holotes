// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { useEffect, useRef, useState } from "react";
import { read, write } from "./api";
import { ErrorMessage } from "./error-message";
import { formatMoney, type Money, type Translate } from "./format";
import type { Messages } from "./messages.generated";

type Props = {
  t: Translate;
  locale: string;
  onError: (error: unknown) => void;
};
type Category = {
  id: number;
  report_kind: string;
  builtin_code: string | null;
  custom_name: string | null;
};
type Item = {
  id: string;
  posted_at: string;
  amount: Money;
  source_fields: Record<string, string>;
  pnl_include: boolean | null;
  pnl_category_id: number | null;
  cf_include: boolean | null;
  cf_category_id: number | null;
  comment: string;
  version: number;
};
type Queue = {
  metrics: { count: string; inflow: string; outflow: string; net: string };
  items: Item[];
};

export function Classification({ t, locale, onError }: Props) {
  const [categories, setCategories] = useState<Category[]>([]);
  const [queue, setQueue] = useState<Queue>();
  const [selected, setSelected] = useState<Item>();
  const [error, setError] = useState<unknown>();
  const [page, setPage] = useState(1);
  const [pendingOnly, setPendingOnly] = useState(true);
  const [draft, setDraft] = useState({ start: "", end: "", direction: "" });
  const [scope, setScope] = useState(draft);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [customName, setCustomName] = useState("");
  const command = useRef<{ payload: string; key: string }>(null);
  const categoryCommand = useRef<{ payload: string; key: string }>(null);

  function queuePath(targetPage: number) {
    const query = new URLSearchParams({
      page: String(targetPage),
      size: "25",
      pending_only: String(pendingOnly),
    });
    if (scope.start) query.set("start", scope.start);
    if (scope.end) query.set("end", scope.end);
    if (scope.direction) query.set("direction", scope.direction);
    return `/classifications?${query}`;
  }

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      read<Category[]>("/categories", controller.signal),
      read<Queue>(queuePath(page), controller.signal),
    ])
      .then(([values, rows]) => {
        if (!controller.signal.aborted) {
          setCategories(values);
          setQueue(rows);
          setError(undefined);
        }
      })
      .catch((issue: unknown) => {
        if (!controller.signal.aborted) {
          setError(issue);
          onError(issue);
        }
      });
    return () => controller.abort();
  }, [page, pendingOnly, scope, revision, onError]);

  async function save(next: boolean) {
    if (!selected) return;
    setBusy(true);
    try {
      const payload = {
        version: selected.version,
        pnl_include: selected.pnl_include,
        pnl_category_id: selected.pnl_category_id,
        cf_include: selected.cf_include,
        cf_category_id: selected.cf_category_id,
        comment: selected.comment,
      };
      const signature = JSON.stringify([selected.id, payload]);
      if (command.current?.payload !== signature) {
        command.current = { payload: signature, key: crypto.randomUUID() };
      }
      await write(
        "PUT",
        `/classifications/${selected.id}`,
        payload,
        command.current.key,
      );
      command.current = null;
      if (next) {
        const fresh = await read<Queue>(queuePath(page));
        const oldPosition =
          queue?.items.findIndex((item) => item.id === selected.id) ?? -1;
        const currentPosition = fresh.items.findIndex(
          (item) => item.id === selected.id,
        );
        const nextPosition =
          currentPosition < 0 ? oldPosition : currentPosition + 1;
        let nextItem = fresh.items[nextPosition];
        if (!nextItem && fresh.items.length === 25) {
          const following = await read<Queue>(queuePath(page + 1));
          nextItem = following.items[0];
          if (nextItem) setPage(page + 1);
        }
        setSelected(nextItem);
        setQueue(fresh);
      } else {
        setSelected(undefined);
      }
      setRevision((value) => value + 1);
      setError(undefined);
    } catch (issue) {
      setError(issue);
      onError(issue);
    } finally {
      setBusy(false);
    }
  }

  function report(kind: "pnl" | "cf") {
    if (!selected) return null;
    const include = kind === "pnl" ? selected.pnl_include : selected.cf_include;
    const category =
      kind === "pnl" ? selected.pnl_category_id : selected.cf_category_id;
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
            onChange={(event) => {
              const value =
                event.target.value === ""
                  ? null
                  : event.target.value === "true";
              setSelected(
                kind === "pnl"
                  ? { ...selected, pnl_include: value, pnl_category_id: null }
                  : { ...selected, cf_include: value, cf_category_id: null },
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
              value={category ?? ""}
              onChange={(event) => {
                const value = event.target.value
                  ? Number(event.target.value)
                  : null;
                setSelected(
                  kind === "pnl"
                    ? { ...selected, pnl_category_id: value }
                    : { ...selected, cf_category_id: value },
                );
              }}
            >
              <option value="">{t("classification-select-category")}</option>
              {categories
                .filter(
                  (entry) =>
                    entry.report_kind ===
                    (kind === "pnl" ? "pnl" : "cash_flow"),
                )
                .map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.custom_name ??
                      t(
                        `category-${entry.builtin_code?.replaceAll("_", "-")}` as Extract<
                          keyof Messages,
                          `category-${string}`
                        >,
                      )}
                  </option>
                ))}
            </select>
          </label>
        )}
        {include === true && (
          <div>
            <label>
              {t("classification-custom-category")}
              <input
                value={customName}
                maxLength={200}
                onChange={(event) => setCustomName(event.target.value)}
              />
            </label>
            <button
              disabled={busy || !customName.trim()}
              onClick={() => {
                setBusy(true);
                const payload = {
                  report_kind: kind === "pnl" ? "pnl" : "cash_flow",
                  name: customName,
                };
                const signature = JSON.stringify(payload);
                if (categoryCommand.current?.payload !== signature) {
                  categoryCommand.current = {
                    payload: signature,
                    key: crypto.randomUUID(),
                  };
                }
                void write<Category>(
                  "POST",
                  "/categories",
                  {
                    ...payload,
                  },
                  categoryCommand.current.key,
                )
                  .then((entry) => {
                    categoryCommand.current = null;
                    setCategories((previous) => [...previous, entry]);
                    setSelected(
                      kind === "pnl"
                        ? { ...selected, pnl_category_id: entry.id }
                        : { ...selected, cf_category_id: entry.id },
                    );
                    setCustomName("");
                  })
                  .catch((issue: unknown) => {
                    setError(issue);
                    onError(issue);
                  })
                  .finally(() => setBusy(false));
              }}
            >
              {t("classification-create-category")}
            </button>
          </div>
        )}
      </fieldset>
    );
  }

  return (
    <section className="panel">
      <ErrorMessage error={error} t={t} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setScope(draft);
          setPage(1);
          setSelected(undefined);
        }}
      >
        <label>
          {t("bank-from")}
          <input
            type="date"
            value={draft.start}
            max={draft.end || undefined}
            onChange={(event) =>
              setDraft({ ...draft, start: event.target.value })
            }
          />
        </label>
        <label>
          {t("bank-to")}
          <input
            type="date"
            value={draft.end}
            min={draft.start || undefined}
            onChange={(event) =>
              setDraft({ ...draft, end: event.target.value })
            }
          />
        </label>
        <label>
          {t("rules-direction")}
          <select
            value={draft.direction}
            onChange={(event) =>
              setDraft({ ...draft, direction: event.target.value })
            }
          >
            <option value="">{t("rules-direction-any")}</option>
            <option value="income">{t("rules-direction-income")}</option>
            <option value="expense">{t("rules-direction-expense")}</option>
          </select>
        </label>
        <button type="submit">{t("classification-apply-filters")}</button>
        <button
          type="button"
          onClick={() => {
            const clean = { start: "", end: "", direction: "" };
            setDraft(clean);
            setScope(clean);
            setPage(1);
            setSelected(undefined);
          }}
        >
          {t("bank-reset-filters")}
        </button>
      </form>
      {!queue && !error && <p role="status">{t("app-loading")}</p>}
      {queue && (
        <>
          <p>
            {t("classification-pending-count", {
              count: queue.metrics.count,
            })}
          </p>
          <p>
            {t("classification-inflow")}:{" "}
            {formatMoney(
              { minor_units: queue.metrics.inflow, currency: "RUB" },
              locale,
            )}{" "}
            · {t("classification-outflow")}:{" "}
            {formatMoney(
              { minor_units: queue.metrics.outflow, currency: "RUB" },
              locale,
            )}{" "}
            · {t("classification-net")}:{" "}
            {formatMoney(
              { minor_units: queue.metrics.net, currency: "RUB" },
              locale,
            )}
          </p>
          <label>
            <input
              type="checkbox"
              checked={pendingOnly}
              onChange={(event) => {
                setPendingOnly(event.target.checked);
                setPage(1);
                setSelected(undefined);
              }}
            />{" "}
            {t("classification-pending-only")}
          </label>
          {queue.items.length === 0 ? (
            <p>{t("classification-empty")}</p>
          ) : (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>{t("classification-date")}</th>
                    <th>{t("classification-counterparty")}</th>
                    <th>{t("classification-amount")}</th>
                    <th>{t("classification-action")}</th>
                  </tr>
                </thead>
                <tbody>
                  {queue.items.map((item) => (
                    <tr key={item.id}>
                      <td>{item.posted_at.slice(0, 10)}</td>
                      <td>{item.source_fields.counterparty_name}</td>
                      <td>{formatMoney(item.amount, locale)}</td>
                      <td>
                        <button onClick={() => setSelected(item)}>
                          {t("classification-edit")}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="actions">
            <button disabled={page === 1} onClick={() => setPage(page - 1)}>
              {t("common-previous")}
            </button>
            <button
              disabled={queue.items.length < 25}
              onClick={() => setPage(page + 1)}
            >
              {t("common-next")}
            </button>
          </div>
        </>
      )}
      {selected && (
        <section className="panel">
          <h2>{t("classification-edit")}</h2>
          <p>{selected.source_fields.payment_purpose}</p>
          {report("pnl")}
          {report("cf")}
          <label>
            {t("classification-comment")}
            <textarea
              value={selected.comment}
              maxLength={4000}
              onChange={(event) =>
                setSelected({ ...selected, comment: event.target.value })
              }
            />
          </label>
          <div className="actions">
            <button disabled={busy} onClick={() => void save(false)}>
              {t("classification-save")}
            </button>
            <button disabled={busy} onClick={() => void save(true)}>
              {t("classification-save-next")}
            </button>
            <button
              disabled={busy}
              onClick={() =>
                setSelected({
                  ...selected,
                  pnl_include: false,
                  pnl_category_id: null,
                  cf_include: false,
                  cf_category_id: null,
                })
              }
            >
              {t("classification-exclude-both")}
            </button>
          </div>
        </section>
      )}
    </section>
  );
}
