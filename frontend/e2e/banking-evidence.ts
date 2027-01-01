// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { appendFileSync } from "node:fs";
import { expect, type APIResponse, type TestInfo } from "@playwright/test";

// Only the x1 runner supplies this file. Never serialize a response, SQL or a log object.
export function bankingEvidence(
  eventFile: string | undefined,
  testInfo: () => Pick<TestInfo, "tags" | "retry">,
  readLogs: () => Promise<string>,
) {
  function saveMeasurements(events: object[]) {
    if (!eventFile) return;
    try {
      appendFileSync(
        eventFile,
        events.map((event) => JSON.stringify(event) + "\n").join(""),
        { mode: 0o600 },
      );
    } catch {
      console.log(JSON.stringify({ kind: "x1_collector_failed" }));
    }
  }
  function observe(
    operation: string,
    durationMs: number,
    response?: Pick<APIResponse, "headers" | "status">,
    detail: {
      series?: number;
      attempt?: number;
      parentMs?: number;
      jobId?: string;
      state?: string;
      lowerMs?: number;
      lost?: boolean;
      rows?: number;
      bytes?: number;
      cancellation?: "client" | "unknown";
    } = {},
  ) {
    if (!eventFile) return;
    const requestId = response?.headers()["x-request-id"];
    const { jobId, state, ...numbers } = detail;
    const info = testInfo();
    saveMeasurements([
      {
        scenario: info.tags.find((tag) => tag.startsWith("@case-"))?.slice(6),
        retry: info.retry,
        operation,
        durationMs,
        ...numbers,
        http: response?.status(),
        requestId:
          requestId && /^[a-f0-9]{32}$/.test(requestId) ? requestId : undefined,
        jobId: jobId && /^[a-f0-9-]{36}$/.test(jobId) ? jobId : undefined,
        state:
          state && /^(queued|running|failed|succeeded)$/.test(state)
            ? state
            : undefined,
      },
    ]);
  }

  async function logFor(id: string | undefined) {
    if (!id) throw new Error("Missing backend request ID");
    const fields = (await readLogs()).split("\n").flatMap((line) => {
      try {
        const event = JSON.parse(line);
        return event.span?.request_id === id ||
          event.spans?.some(
            (span: { request_id?: string }) => span.request_id === id,
          )
          ? [event.fields]
          : [];
      } catch {
        return [];
      }
    });
    if (eventFile && /^[a-f0-9]{32}$/.test(id)) {
      const events: object[] = [];
      for (const f of fields) {
        for (const field of [
          "elapsed_ms",
          "parse_ms",
          "queue_wait_ms",
          "begin_ms",
          "lock_wait_ms",
          "commit_ms",
          "facts_ms",
          "links_ms",
        ]) {
          if (
            typeof f?.[field] !== "number" ||
            (field === "elapsed_ms" && f.message !== "http response")
          )
            continue;
          events.push({
            requestId: id,
            operation: field,
            durationMs: f[field],
            http: Number.isInteger(f.status) ? f.status : undefined,
            outcome:
              f.committed === false || f.message === "bank write lock failed"
                ? "error"
                : "completed",
          });
        }
        if (
          f?.message === "bank import chunk" &&
          ["facts", "links", "conflicts", "prepare"].includes(f.stage)
        )
          events.push({
            requestId: id,
            operation: "chunk-" + f.stage,
            durationMs: Number(f.elapsed_us) / 1000,
            chunk: Number(f.chunk_no),
            rows: Number(f.rows),
            bytes: Number(f.payload_bytes),
            outcome: f.ok ? "completed" : "error",
          });
        if (
          f?.message === "bank database failure" &&
          /^[0-9A-Z]{5}$/.test(f.sqlstate)
        )
          events.push({
            requestId: id,
            operation: "sqlFailure",
            sqlstate: f.sqlstate,
          });
      }
      saveMeasurements(events);
    }
    return fields;
  }

  return { observe, logFor };
}

type ConfirmImportResult = {
  id: string;
  received: number;
  inserted: number;
  duplicates: number;
};

type ImportFinancialSnapshot = {
  facts: {
    count: string;
    unique: string;
    minor: string;
    currency: string;
    series_count: string;
  };
  batch: { preview: string; received: number; inserted: number };
  links: string;
  receipt_count: string;
  audit_count: string;
  history_count: string;
};

export function assertSuccessfulImportFinancials(
  financial: ImportFinancialSnapshot,
  payload: unknown,
  candidate: {
    id: string;
    raw_rows: number;
    received: number;
    errors: unknown[];
  },
  rows: number,
  cumulativeRows: number,
  cumulativeBatches: number,
) {
  const result = payload as ConfirmImportResult;
  expect(candidate.raw_rows).toBe(rows);
  expect(candidate.received).toBe(rows);
  expect(candidate.errors).toEqual([]);
  expect(result).toMatchObject({
    received: rows,
    inserted: rows,
    duplicates: 0,
  });
  expect(result.id).toMatch(/^[a-f0-9-]{36}$/);
  expect(financial.facts).toEqual({
    count: String(cumulativeRows),
    unique: String(cumulativeRows),
    minor: String(BigInt(cumulativeRows) * 100n),
    currency: "RUB",
    series_count: String(rows),
  });
  expect(financial.batch).toEqual({
    preview: candidate.id,
    received: rows,
    inserted: rows,
  });
  expect(financial.links).toBe(String(rows));
  expect(financial.receipt_count).toBe("1");
  expect(financial.audit_count).toBe("1");
  expect(financial.history_count).toBe(String(cumulativeBatches));
}
