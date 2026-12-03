// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { makeBundle, translator } from "./format";
import { communityKeys } from "./messages.generated";

const entries = import.meta.glob("../../locales/**/*.ftl", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;

function sources(prefix: string) {
  return Object.entries(entries)
    .filter(([path]) => path.startsWith(prefix) && !path.endsWith("/cli.ftl"))
    .map(([, text]) => text);
}

const russian = makeBundle("ru", sources("../../locales/ru/"));
export const languages = ["ru", ...Object.keys(communityKeys)];
export const labels = new Intl.DisplayNames(["ru"], { type: "language" });

export function i18n(preferred?: string) {
  const locale = preferred && languages.includes(preferred) ? preferred : "ru";
  const allowed = communityKeys[locale];
  const selected = allowed
    ? makeBundle(locale, sources(`../../locales/community/${locale}/`), allowed)
    : undefined;
  return { locale, t: translator(russian, selected) };
}
