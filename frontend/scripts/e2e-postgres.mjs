// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { pathToFileURL } from "node:url";
import { get } from "node:https";
import { readFile } from "node:fs/promises";

export function trustedHealth(
  url,
  ca,
  signal,
  { checkServerIdentity, timeout = 1500 } = {},
) {
  return new Promise((resolve, reject) => {
    let received = false;
    const request = get(
      url,
      {
        ca,
        signal,
        agent: false,
        ...(checkServerIdentity ? { checkServerIdentity } : {}),
        lookup: (_name, options, callback) => {
          if (options.all)
            callback(null, [{ address: "127.0.0.1", family: 4 }]);
          else callback(null, "127.0.0.1", 4);
        },
      },
      (response) => {
        received = true;
        let body = "";
        response.setEncoding("utf8");
        response.on("error", (error) =>
          reject(new Error("Incomplete health response", { cause: error })),
        );
        response.on("data", (chunk) => {
          body += chunk;
          if (body.length > 4096)
            request.destroy(new Error("Oversized health response"));
        });
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            requestId: response.headers["x-request-id"],
            body,
          }),
        );
      },
    );
    request.setTimeout(timeout, () =>
      request.destroy(
        Object.assign(new Error("HTTPS readiness timeout"), {
          code: "ETIMEDOUT",
        }),
      ),
    );
    request.on("error", (error) =>
      reject(
        received
          ? new Error("Incomplete health response", { cause: error })
          : error,
      ),
    );
  });
}

// Use the migration bytes shipped by the selected image, including for a
// previous release that predates this runner. SQLx hashes the unmodified SQL.
export const artifactLedgerScript = String.raw`
archive=/usr/share/doc/holotes/holotes-corresponding-source.tar.gz
sha256sum "$archive"
members=$(tar -tzf "$archive")
files=$(printf '%s\n' "$members" | grep '^backend/crates/postgres/migrations/[^/]*\.sql$')
printf '%s\n' "$files" | while IFS= read -r file; do
  name=$(basename "$file")
  case "$name" in *.down.sql) continue ;; esac
  sql=$(mktemp /dev/shm/holotes-ledger.XXXXXXXX)
  tar -xOzf "$archive" "$file" > "$sql"
  hash=$(sha384sum "$sql")
  rm "$sql"
  version=$(printf '%s' "$name" | cut -d _ -f 1)
  printf '%s|%s\n' "$version" "$(printf '%s' "$hash" | cut -d ' ' -f 1)"
done
`;

export const ledgerQuery =
  "SELECT version, encode(checksum, 'hex'), success FROM holotes._sqlx_migrations ORDER BY version";

export function artifactLedger(image, sourceHash, output) {
  const [archive, ...lines] = output.trim().split(/\r?\n/);
  if (
    !/^sha256:[a-f0-9]{64}$/.test(image) ||
    !/^[a-f0-9]{64}$/.test(sourceHash) ||
    archive?.split(" ")[0] !== sourceHash
  )
    throw new Error("Migration archive does not match the confirmed artifact");
  const versions = new Map();
  for (const line of lines) {
    const match = /^(\d+)\|([a-f0-9]{96})$/.exec(line);
    if (!match) throw new Error("Invalid artifact migration entry");
    const version = BigInt(match[1]);
    if (version < 1n || version > 9223372036854775807n || versions.has(version))
      throw new Error("Invalid or duplicate artifact migration version");
    versions.set(version, match[2]);
  }
  const sorted = [...versions].sort(([a], [b]) => (a < b ? -1 : 1));
  if (!sorted.length) throw new Error("Empty artifact migration ledger");
  return {
    image,
    sourceHash,
    version: String(sorted.at(-1)[0]),
    rows: sorted.map(([version, checksum]) => `${version}|${checksum}|t`),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  switch (process.argv[2]) {
    case "script":
      process.stdout.write(artifactLedgerScript);
      break;
    case "query":
      process.stdout.write(ledgerQuery);
      break;
    case "health": {
      const url = new URL(process.argv[3]);
      if (
        url.protocol !== "https:" ||
        url.hostname !== "localhost" ||
        !/^\/health\/(live|ready)$/.test(url.pathname)
      )
        throw new Error("Expected disposable HTTPS health URL");
      const ca = await readFile(process.argv[4]);
      const evidence = await trustedHealth(url, ca, AbortSignal.timeout(2000));
      process.stdout.write(JSON.stringify(evidence));
      break;
    }
    case "validate": {
      const { image, sourceHash, output } = JSON.parse(
        Buffer.concat(await Array.fromAsync(process.stdin)).toString("utf8"),
      );
      process.stdout.write(
        JSON.stringify(artifactLedger(image, sourceHash, output)),
      );
      break;
    }
    default:
      throw new Error("Unknown migration ledger command");
  }
}

export const standDatabase = "holotes_dev";
const cloneName = /^holotes_e2e_[a-f0-9]{12}$/;
export const adminRole = "holotes_bootstrap";
export const observerRole = "holotes_e2e_observer";

export function templateName(id) {
  return `holotes_e2e_template_${id.slice(-12)}`;
}

export function knownDatabase(id, database) {
  if (
    !["postgres", standDatabase, templateName(id)].includes(database) &&
    !cloneName.test(database)
  )
    throw new Error("Invalid disposable database identity");
}

export async function boundedSql(
  { id, currentDbContainer, verifyEngine, engineCommand },
  budget,
  database,
  statement,
  marker,
  role = adminRole,
) {
  knownDatabase(id, database);
  budget.signal.throwIfAborted();
  await verifyEngine(budget, budget.infrastructure ? 1000 : undefined); // SQL exec
  const dbContainer = currentDbContainer();
  if (!/^[a-f0-9]{64}$/.test(dbContainer ?? ""))
    throw new Error("No pinned PostgreSQL container");
  const { argv, pgOptions } = sqlCommand(
    budget,
    database,
    statement,
    marker,
    role,
  );
  return engineCommand(
    budget,
    ["exec", "-e", pgOptions, dbContainer, ...argv],
    "execute disposable SQL",
  );
}

export function sqlCommand(budget, database, statement, marker, role) {
  const remainingMs = Math.max(
    1,
    Math.floor(budget.deadline - performance.now() - 500),
  );
  const guard = `DO $guard$ BEGIN
    IF current_database() <> '${database}' OR session_user <> '${role}'
       OR current_user <> '${role}'${
         marker === undefined
           ? ""
           : ` OR shobj_description((SELECT oid FROM pg_database WHERE datname=current_database()), 'pg_database')
            IS DISTINCT FROM '${marker}'`
       }
    THEN RAISE EXCEPTION 'Unexpected disposable SQL connection'; END IF;
    END $guard$`;
  // Two -c arguments share the connection. ON_ERROR_STOP prevents executing
  // the statement after a failed guard. No psql startup or backslash command.
  if (
    typeof statement !== "string" ||
    !statement.trim() ||
    statement.trimStart().startsWith("\\")
  )
    throw new Error("Invalid disposable SQL statement");
  return {
    pgOptions: `PGOPTIONS=-c statement_timeout=${remainingMs}`,
    argv: [
      "psql",
      "-XqAt",
      "-h",
      "/var/run/postgresql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      role,
      "-d",
      database,
      "-c",
      guard,
      "-c",
      statement,
    ],
  };
}

export async function assertNoClients(id, boundedSql, budget, database) {
  knownDatabase(id, database);
  if (
    (await boundedSql(
      budget,
      "postgres",
      `SELECT count(*) FROM pg_stat_activity WHERE datname='${database}' AND backend_type='client backend'`,
    )) !== "0"
  )
    throw new Error(`Cannot establish PostgreSQL quiescence for ${database}`);
}
