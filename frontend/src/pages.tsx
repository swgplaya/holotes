// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { read, write } from "./api";
import type { AuditPage, Role, Session, User } from "./api";
import type { Translate } from "./format";
import { languages, labels } from "./i18n";
import { ErrorMessage } from "./error-message";
import { newPassword, PasswordFields } from "./password-fields";

const roles: Role[] = ["administrator", "editor", "viewer"];
const actions = [
  "bank-import-confirmed",
  "bank-original-downloaded",
  "bank-batch-deleted",
  "bank-unlinked-deleted",
  "bank-cleared",
  "classification-changed",
  "category-created",
  "rule-created",
  "rule-changed",
  "rule-deleted",
  "rules-applied",
  "rules-imported",
  "company-initialized",
  "login-succeeded",
  "login-failed",
  "logout",
  "session-revoked",
  "user-created",
  "role-changed",
  "user-activated",
  "user-deactivated",
  "password-changed",
  "password-reset",
  "administrator-recovered",
  "locale-changed",
] as const;

function languageLabel(language: string) {
  try {
    return labels.of(language) ?? language;
  } catch {
    return language;
  }
}

interface Common {
  t: Translate;
  locale: string;
  onError: (issue: unknown) => void;
}
interface UserProps extends Common {
  user: User;
  onUser: (user: User) => void;
}

function date(locale: string, value: number) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "short",
    timeStyle: "short",
  }).format(value * 1000);
}

function form(event: FormEvent<HTMLFormElement>) {
  event.preventDefault();
  const element = event.currentTarget;
  return { element, data: new FormData(element) };
}

function TableState({
  pending,
  empty,
  t,
}: {
  pending: boolean;
  empty: boolean;
  t: Translate;
}) {
  if (pending)
    return (
      <p className="notice" role="status">
        {t("app-loading")}
      </p>
    );
  if (empty) return <p className="muted">{t("common-table-empty")}</p>;
  return null;
}

function useTask(onError: Common["onError"]) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await task();
    } catch (issue) {
      setError(issue);
      onError(issue);
    } finally {
      setBusy(false);
    }
  }
  return { run, busy, error, setError };
}

interface ProfileProps extends UserProps {
  onChangePassword: (
    current: FormDataEntryValue | null,
    password: string,
  ) => Promise<boolean>;
  sessionsRevision: number;
  isCurrentSession: () => boolean;
  onRevoked: () => void;
}

export function Profile({
  t,
  locale,
  onError,
  user,
  onUser,
  onChangePassword,
  sessionsRevision,
  isCurrentSession,
  onRevoked,
}: ProfileProps) {
  const [sessions, setSessions] = useState<Session[]>();
  const [notice, setNotice] = useState<
    "profile-saved" | "profile-password-changed"
  >();
  const [passwordRevision, setPasswordRevision] = useState(0);
  const { run, busy, error, setError } = useTask(onError);
  const available = languages.includes(user.locale)
    ? languages
    : [...languages, user.locale];

  useEffect(() => {
    let current = true;
    read<Session[]>("/sessions")
      .then((value) => {
        if (current && isCurrentSession()) setSessions(value);
      })
      .catch((issue) => {
        if (current && isCurrentSession()) {
          setError(issue);
          onError(issue);
        }
      });
    return () => {
      current = false;
    };
  }, [onError, setError, sessionsRevision, isCurrentSession]);

  async function revoke(id: string) {
    try {
      await write("DELETE", `/sessions/${id}`);
    } catch (issue) {
      if (isCurrentSession()) throw issue;
      return;
    }
    // Focus can remount Profile while the same session's DELETE is pending.
    if (isCurrentSession()) {
      setSessions(undefined);
      onRevoked();
    }
  }

  return (
    <>
      <ErrorMessage error={error} t={t} />
      {notice && (
        <p role="status" className="notice">
          {t(notice)}
        </p>
      )}
      <div className="form-grid">
        <section className="panel">
          <h2>{t("profile-title")}</h2>
          <form
            onSubmit={(event) => {
              const { data } = form(event);
              void run(async () => {
                let updated: User;
                try {
                  updated = await write<User>("PATCH", "/profile", {
                    locale: data.get("locale"),
                    version: user.version,
                  });
                } catch (issue) {
                  if (isCurrentSession()) throw issue;
                  return;
                }
                if (!isCurrentSession()) return;
                onUser(updated);
                setNotice("profile-saved");
              });
            }}
          >
            <label>
              {t("profile-language")}
              <select name="locale" defaultValue={user.locale}>
                {available.map((language) => (
                  <option key={language} value={language}>
                    {language === "ru"
                      ? t("profile-russian")
                      : languageLabel(language)}
                  </option>
                ))}
              </select>
            </label>
            <button disabled={busy}>{t("common-save")}</button>
          </form>
        </section>
        <section className="panel">
          <h2>{t("profile-change-password")}</h2>
          <form
            onSubmit={(event) => {
              const { element, data } = form(event);
              void run(async () => {
                if (
                  !(await onChangePassword(
                    data.get("current"),
                    newPassword(data),
                  ))
                )
                  return;
                element.reset();
                setPasswordRevision((revision) => revision + 1);
                setNotice("profile-password-changed");
                setSessions(undefined);
              });
            }}
          >
            <label>
              {t("profile-current-password")}
              <input
                type="password"
                name="current"
                required
                autoComplete="current-password"
              />
            </label>
            <PasswordFields key={passwordRevision} t={t} />
            <button className="primary" disabled={busy}>
              {t("profile-change-password")}
            </button>
          </form>
        </section>
      </div>
      <section className="panel">
        <h2>{t("profile-sessions")}</h2>
        <p className="muted">
          {sessions && t("profile-active-sessions", { count: sessions.length })}
        </p>
        <TableState
          pending={!sessions && !error}
          empty={sessions?.length === 0}
          t={t}
        />
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{t("profile-sessions")}</th>
                <th>{t("profile-last-seen")}</th>
                <th>{t("profile-expires")}</th>
                <th>{t("users-actions")}</th>
              </tr>
            </thead>
            <tbody>
              {sessions?.map((session) => (
                <tr key={session.id}>
                  <td>
                    {t(
                      session.current
                        ? "profile-current-session"
                        : "profile-other-session",
                    )}
                  </td>
                  <td>{date(locale, session.last_seen_at)}</td>
                  <td>{date(locale, session.expires_at)}</td>
                  <td>
                    {!session.current && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void run(() => revoke(session.id))}
                      >
                        {t("profile-session-revoke")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

export function Users({ t, onError, onUser, user }: UserProps) {
  const [users, setUsers] = useState<User[]>();
  const [reset, setReset] = useState<User>();
  const [passwordRevision, setPasswordRevision] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const { run, busy, error, setError } = useTask(onError);
  useEffect(() => {
    if (reset && !dialog.current?.open) dialog.current?.showModal();
  }, [reset]);
  useEffect(() => {
    let active = true;
    read<User[]>("/users")
      .then((value) => {
        if (active) setUsers(value);
      })
      .catch((issue) => {
        if (active) {
          setError(issue);
          onError(issue);
        }
      });
    return () => {
      active = false;
    };
  }, [onError, setError]);

  function update(target: User, fields: { role: Role } | { active: boolean }) {
    void run(async () => {
      const changed = await write<User>("PATCH", `/users/${target.id}`, {
        version: target.version,
        ...fields,
      });
      if (changed.id === user.id) onUser(await read<User>("/profile"));
      else setUsers(await read<User[]>("/users"));
    });
  }

  return (
    <>
      <ErrorMessage error={error} t={t} />
      <section className="panel">
        <h2>{t("users-add")}</h2>
        <form
          className="inline-form"
          onSubmit={(event) => {
            const { element, data } = form(event);
            void run(async () => {
              await write("POST", "/users", {
                login: data.get("login"),
                password: newPassword(data),
                role: data.get("role"),
              });
              element.reset();
              setPasswordRevision((revision) => revision + 1);
              setUsers(await read<User[]>("/users"));
            });
          }}
        >
          <label>
            {t("login-login")}
            <input
              name="login"
              required
              minLength={3}
              maxLength={64}
              autoComplete="off"
            />
          </label>
          <PasswordFields key={passwordRevision} t={t} />
          <label>
            {t("users-role")}
            <select name="role" defaultValue="viewer">
              {roles.map((role) => (
                <option key={role} value={role}>
                  {t(`role-${role}`)}
                </option>
              ))}
            </select>
          </label>
          <button className="primary" disabled={busy}>
            {t("common-create")}
          </button>
        </form>
      </section>
      <section className="panel table-panel">
        <TableState
          pending={!users && !error}
          empty={users?.length === 0}
          t={t}
        />
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{t("login-login")}</th>
                <th>{t("users-role")}</th>
                <th>{t("users-state")}</th>
                <th>{t("users-actions")}</th>
              </tr>
            </thead>
            <tbody>
              {users?.map((target) => (
                <tr key={target.id}>
                  <td>{target.login}</td>
                  <td>
                    <select
                      aria-label={t("users-role")}
                      value={target.role}
                      disabled={busy}
                      onChange={(event) =>
                        update(target, { role: event.target.value as Role })
                      }
                    >
                      {roles.map((role) => (
                        <option key={role} value={role}>
                          {t(`role-${role}`)}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    {t(target.active ? "users-active" : "users-inactive")}
                  </td>
                  <td className="actions">
                    <button
                      disabled={busy}
                      onClick={() => update(target, { active: !target.active })}
                    >
                      {t(target.active ? "users-disable" : "users-enable")}
                    </button>
                    <button disabled={busy} onClick={() => setReset(target)}>
                      {t("users-reset")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {reset && (
        <dialog
          ref={dialog}
          onClose={() => setReset(undefined)}
          aria-labelledby="reset-title"
        >
          <h2 id="reset-title">
            {t("users-reset-title", { login: reset.login })}
          </h2>
          <form
            className="inline-form"
            onSubmit={(event) => {
              const { data, element } = form(event);
              void run(async () => {
                await write("POST", `/users/${reset.id}/password`, {
                  version: reset.version,
                  password: newPassword(data),
                });
                element.reset();
                setReset(undefined);
                if (reset.id === user.id) onUser(await read<User>("/profile"));
                else setUsers(await read<User[]>("/users"));
              });
            }}
          >
            <PasswordFields t={t} />
            <ErrorMessage error={error} t={t} />
            <div className="actions">
              <button
                type="button"
                disabled={busy}
                onClick={() => dialog.current?.close()}
              >
                {t("common-cancel")}
              </button>
              <button className="primary" disabled={busy}>
                {t("users-reset")}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </>
  );
}

export function Audit({ t, locale, onError }: Common) {
  const [result, setResult] = useState<AuditPage>();
  const [error, setError] = useState<unknown>();
  const [cursors, setCursors] = useState<number[]>([]);
  const before = cursors.at(-1);
  useEffect(() => {
    let current = true;
    read<AuditPage>(
      `/audit?limit=30${before === undefined ? "" : `&before=${before}`}`,
    )
      .then((value) => {
        if (current) {
          setResult(value);
          setError(undefined);
        }
      })
      .catch((issue) => {
        if (current) {
          setError(issue);
          onError(issue);
        }
      });
    return () => {
      current = false;
    };
  }, [before, onError]);

  return (
    <section className="panel table-panel">
      <ErrorMessage error={error} t={t} />
      <TableState pending={!result && !error} empty={false} t={t} />
      {result && result.events.length === 0 && <p>{t("audit-empty")}</p>}
      {result && result.events.length > 0 && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{t("audit-date")}</th>
                <th>{t("audit-action")}</th>
                <th>{t("audit-actor")}</th>
                <th>{t("audit-target")}</th>
                <th>{t("audit-details")}</th>
              </tr>
            </thead>
            <tbody>
              {result.events.map((event) => {
                const action = actions.find(
                  (value) => value === event.action.replaceAll("_", "-"),
                );
                return (
                  <tr key={event.id}>
                    <td>{date(locale, event.occurred_at)}</td>
                    <td>{t(action ? `audit-${action}` : "audit-other")}</td>
                    <td>
                      {event.actor_login ??
                        (event.actor_id ? t("common-none") : t("audit-system"))}
                    </td>
                    <td>{event.target_login ?? t("common-none")}</td>
                    <td>
                      <details>
                        <summary>{t("audit-details")}</summary>
                        <dl className="audit-details">
                          <dt>{t("audit-actor-id")}</dt>
                          <dd>{event.actor_id ?? t("common-none")}</dd>
                          <dt>{t("audit-target-id")}</dt>
                          <dd>{event.target_id ?? t("common-none")}</dd>
                          <dt>{t("audit-request-id")}</dt>
                          <dd>{event.request_id ?? t("common-none")}</dd>
                          {event.bank_batch_id && (
                            <>
                              <dt>{t("audit-bank-batch-id")}</dt>
                              <dd>{event.bank_batch_id}</dd>
                            </>
                          )}
                          {event.bank_transaction_id && (
                            <>
                              <dt>{t("audit-bank-transaction-id")}</dt>
                              <dd>{event.bank_transaction_id}</dd>
                            </>
                          )}
                        </dl>
                      </details>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div className="actions pagination">
        <button
          disabled={!cursors.length}
          onClick={() => setCursors(cursors.slice(0, -1))}
        >
          {t("common-previous")}
        </button>
        <button
          disabled={!result?.next_before}
          onClick={() => {
            if (result?.next_before)
              setCursors([...cursors, result.next_before]);
          }}
        >
          {t("common-next")}
        </button>
      </div>
    </section>
  );
}
