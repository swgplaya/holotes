// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { ApiError, read, write } from "./api";
import type { Account, User } from "./api";
import { i18n } from "./i18n";
import { parseBuildInfo } from "./source-info";
import { ErrorMessage } from "./error-message";
import { Audit, Profile, Users } from "./pages";
import { Imports, Operations } from "./banking";
import "./styles.css";

const brand = "HOLOTES";
const groups = [
  {
    title: "common-data",
    permission: "read_data",
    items: [
      ["operations", "nav-operations"],
      ["classification", "nav-classification"],
      ["rules", "nav-rules"],
      ["import", "nav-import"],
    ],
  },
  {
    title: "common-finance",
    permission: "read_finance",
    items: [
      ["pnl", "nav-pnl"],
      ["cash-flow", "nav-cash-flow"],
      ["unit-economics", "nav-unit-economics"],
      ["calendar", "nav-calendar"],
    ],
  },
  {
    title: "common-admin",
    permission: "administer_identity",
    items: [
      ["users", "nav-users"],
      ["audit", "nav-audit"],
    ],
  },
] as const;

type Translator = ReturnType<typeof i18n>["t"];

function SourceOffer({ t }: { t: Translator }) {
  const [builds, setBuilds] = useState<
    Partial<Record<"frontend" | "backend", ReturnType<typeof parseBuildInfo>>>
  >({});

  useEffect(() => {
    const controller = new AbortController();
    async function load(component: "frontend" | "backend", path: string) {
      try {
        const response = await fetch(path, {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (!response.ok) return;
        const info = parseBuildInfo(await response.json());
        if (!controller.signal.aborted)
          setBuilds((current) => ({ ...current, [component]: info }));
      } catch {
        // A missing component offer cannot be replaced with another build.
      }
    }
    void load("frontend", "/build-info.json");
    void load("backend", "/backend-build-info.json");
    return () => controller.abort();
  }, []);

  if (!builds.frontend && !builds.backend) return null;

  return (
    <footer className="source-offer" aria-label={t("source-offer-label")}>
      {(["frontend", "backend"] as const).map((component) => {
        const build = builds[component];
        if (!build) return null;
        return (
          <div key={component}>
            <a href={build.sourceUrl} download>
              {t(component === "frontend" ? "source-web" : "source-server")}
            </a>{" "}
            <span>
              {t("source-version")}: <code>{build.version}</code>
            </span>{" "}
            <span>
              {t("source-build-id")}: <code>{build.buildId}</code>
            </span>{" "}
            <span>
              {t("source-archive-sha")}: <code>{build.sourceSha256}</code>
            </span>
          </div>
        );
      })}
      <a href="/LICENSE">{t("source-license")}</a>
      <a href="/THIRD_PARTY_NOTICES.md">{t("source-third-party")}</a>
      <p>{t("source-license-notice")}</p>
    </footer>
  );
}

type Screen = "loading" | "setup" | "login" | "ready" | "offline";

function path() {
  return window.location.pathname.replace(/^\/+|\/+$/g, "");
}

function App() {
  const [user, setUser] = useState<Account>();
  const [screen, setScreen] = useState<Screen>("loading");
  const [page, setPage] = useState(path);
  const [theme, setTheme] = useState(
    () =>
      localStorage.getItem("holotes-theme") ??
      (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
  );
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [navigation, setNavigation] = useState(false);
  const navToggle = useRef<HTMLButtonElement>(null);
  const navigationRegion = useRef<HTMLElement>(null);
  const mainContent = useRef<HTMLElement>(null);
  const { t, locale } = i18n(user?.locale);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("holotes-theme", theme);
  }, [theme]);
  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = brand;
  }, [locale]);
  useEffect(() => {
    const listener = () => setPage(path());
    addEventListener("popstate", listener);
    return () => removeEventListener("popstate", listener);
  }, []);
  useEffect(() => {
    if (navigation) navigationRegion.current?.querySelector("a")?.focus();
  }, [navigation]);
  useEffect(() => {
    const mobile = matchMedia("(max-width: 760px)");
    function closeOnDesktop(event: MediaQueryListEvent) {
      if (!event.matches) setNavigation(false);
    }
    mobile.addEventListener("change", closeOnDesktop);
    return () => mobile.removeEventListener("change", closeOnDesktop);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    async function start() {
      try {
        const { initialized } = await read<{ initialized: boolean }>(
          "/auth/status",
          controller.signal,
        );
        if (!initialized) {
          setScreen("setup");
          return;
        }
        const current = await read<Account>("/profile", controller.signal);
        setUser(current);
        setScreen("ready");
      } catch (issue) {
        if (controller.signal.aborted) return;
        setScreen(
          issue instanceof ApiError && issue.status === 401
            ? "login"
            : "offline",
        );
      }
    }
    void start();
    return () => controller.abort();
  }, [attempt]);

  const handleError = useCallback((issue: unknown) => {
    if (issue instanceof ApiError && issue.status === 401) {
      setUser(undefined);
      setScreen("login");
      setError(new ApiError(401, "session", issue.requestId));
    }
  }, []);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError(undefined);
    try {
      await write<User>("POST", "/auth/login", {
        login: data.get("login"),
        password: data.get("password"),
      });
      setUser(await read<Account>("/profile"));
      setScreen("ready");
    } catch (issue) {
      setError(issue);
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    setBusy(true);
    setError(undefined);
    try {
      await write("POST", "/auth/logout");
      setUser(undefined);
      setScreen("login");
    } catch (issue) {
      handleError(issue);
      if (!(issue instanceof ApiError && issue.status === 401)) setError(issue);
    } finally {
      setBusy(false);
    }
  }

  function retry() {
    setScreen("loading");
    setAttempt(attempt + 1);
  }
  function toggleTheme() {
    setTheme(theme === "dark" ? "light" : "dark");
  }

  const currentPage =
    page || (user?.permissions.includes("read_data") ? "operations" : "pnl");

  function navigate(target: string) {
    if (page !== target) history.pushState(null, "", `/${target}`);
    setPage(target);
    if (navigation) requestAnimationFrame(() => mainContent.current?.focus());
    setNavigation(false);
    setError(undefined);
  }

  function nav(target: string, label: string) {
    return (
      <a
        key={target}
        href={`/${target}`}
        aria-current={currentPage === target ? "page" : undefined}
        onClick={(event) => {
          if (
            event.ctrlKey ||
            event.metaKey ||
            event.shiftKey ||
            event.altKey ||
            event.button !== 0
          )
            return;
          event.preventDefault();
          navigate(target);
        }}
      >
        <span>{label}</span>
      </a>
    );
  }

  const themeButton = (
    <button
      type="button"
      className="subtle"
      onClick={toggleTheme}
      aria-label={t("common-theme")}
    >
      {t(theme === "dark" ? "theme-light" : "theme-dark")}
    </button>
  );

  if (screen !== "ready" || !user) {
    const title =
      screen === "setup"
        ? t("setup-title")
        : screen === "login"
          ? t("login-title")
          : screen === "offline"
            ? t("errors-unavailable")
            : t("app-loading");
    return (
      <div className="welcome">
        <header className="welcome-brand">
          <strong>{brand}</strong>
          {themeButton}
        </header>
        <main className="login-card">
          <h1>{title}</h1>
          {screen === "setup" && (
            <>
              <p>{t("setup-hint")}</p>
              <button onClick={retry}>{t("common-retry")}</button>
            </>
          )}
          {screen === "offline" && (
            <button onClick={retry}>{t("common-retry")}</button>
          )}
          {screen === "login" && (
            <form onSubmit={signIn}>
              <label>
                {t("login-login")}
                <input
                  name="login"
                  autoComplete="username"
                  required
                  maxLength={64}
                />
              </label>
              <label>
                {t("login-password")}
                <input
                  name="password"
                  autoComplete="current-password"
                  type="password"
                  required
                />
              </label>
              <ErrorMessage error={error} t={t} />
              <button className="primary" disabled={busy}>
                {t("login-submit")}
              </button>
            </form>
          )}
        </main>
        <SourceOffer t={t} />
      </div>
    );
  }

  function updateUser(next: User) {
    setUser((previous) => (previous ? { ...previous, ...next } : previous));
  }
  const group = groups.find(({ items }) =>
    items.some(([target]) => target === currentPage),
  );
  const item = group?.items.find(([target]) => target === currentPage);
  const settings = currentPage === "settings";
  const allowed = settings
    ? user.permissions.includes("manage_profile")
    : !!group && user.permissions.includes(group.permission);
  const common = { t, locale, onError: handleError };
  const title = settings
    ? t("nav-settings")
    : item
      ? t(item[1])
      : t("errors-route-not-found");
  let content: ReactNode;
  if (!allowed)
    content =
      item || settings ? (
        <p role="alert" className="notice error">
          {t("errors-route-forbidden")}
        </p>
      ) : null;
  else if (settings)
    content = <Profile {...common} user={user} onUser={updateUser} />;
  else if (currentPage === "users")
    content = <Users {...common} onUser={updateUser} user={user} />;
  else if (currentPage === "audit") content = <Audit {...common} />;
  else if (currentPage === "operations") content = <Operations {...common} />;
  else if (currentPage === "import")
    content = (
      <Imports
        key={user.id}
        {...common}
        userId={user.id}
        onOperations={() => navigate("operations")}
        admin={user.permissions.includes("administer_financial_data")}
      />
    );
  else
    content = (
      <section className="panel placeholder">
        <h2>{t("page-unavailable")}</h2>
        <p>{t("page-unavailable-detail")}</p>
      </section>
    );

  return (
    <div
      className="workspace"
      onKeyDown={(event) => {
        if (navigation && event.key === "Escape") {
          setNavigation(false);
          navToggle.current?.focus();
        }
      }}
    >
      <aside
        ref={navigationRegion}
        className={navigation ? "sidebar open" : "sidebar"}
        id="sidebar"
      >
        <button
          className="mobile-nav sidebar-dismiss"
          onClick={() => {
            setNavigation(false);
            navToggle.current?.focus();
          }}
        >
          {t("nav-close")}
        </button>
        <div className="brand">
          <strong>{brand}</strong>
          <span className="company-name" dir="auto">
            {user.company_name}
          </span>
        </div>
        <nav aria-label={t("nav-label")}>
          {groups
            .filter(({ permission }) => user.permissions.includes(permission))
            .map(({ title, items }) => (
              <section key={title} aria-labelledby={title}>
                <p id={title}>{t(title)}</p>
                {items.map(([target, key]) => nav(target, t(key)))}
              </section>
            ))}
          {user.permissions.includes("manage_profile") && (
            <div className="nav-settings">
              {nav("settings", t("nav-settings"))}
            </div>
          )}
        </nav>
      </aside>
      <div className="work-area">
        <header className="toolbar">
          <button
            className="mobile-nav subtle"
            ref={navToggle}
            onClick={() => setNavigation(!navigation)}
            aria-expanded={navigation}
            aria-controls="sidebar"
          >
            {t("nav-label")}
          </button>
          <span className="account">
            {user.login}
            <small>{t(`role-${user.role}`)}</small>
          </span>
          {themeButton}
          <button className="subtle" onClick={logout} disabled={busy}>
            {t("profile-logout")}
          </button>
        </header>
        <main
          ref={mainContent}
          inert={navigation}
          tabIndex={-1}
          className={
            settings
              ? "page settings-page"
              : currentPage === "operations" && allowed
                ? "page operations-page"
                : "page"
          }
        >
          <h1>{title}</h1>
          <ErrorMessage error={error} t={t} />
          {content}
        </main>
        <SourceOffer t={t} />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
