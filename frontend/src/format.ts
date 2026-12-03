// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { FluentBundle, FluentResource } from "@fluent/bundle";
import type { Messages } from "./messages.generated.ts";

export type Money = { minor_units: string; currency: "RUB" };

export function formatMoney(money: Money, locale: string): string {
  const minor = BigInt(money.minor_units);
  const magnitude = minor < 0n ? -minor : minor;
  const whole = magnitude / 100n;
  const fraction = new Intl.NumberFormat(locale, {
    useGrouping: false,
    minimumIntegerDigits: 2,
  }).format(magnitude % 100n);
  const formatter = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: money.currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const negativeSubunit = minor < 0n && whole === 0n;
  const display = minor < 0n ? (negativeSubunit ? -1n : -whole) : whole;
  const zero = new Intl.NumberFormat(locale, { useGrouping: false }).format(0n);
  return formatter
    .formatToParts(display)
    .map((part) => {
      if (part.type === "fraction") return fraction;
      if (negativeSubunit && part.type === "integer") return zero;
      return part.value;
    })
    .join("");
}

export type MessageKey = keyof Messages;
export type Translate = <K extends MessageKey>(
  key: K,
  ...params: Messages[K] extends undefined ? [] : [Messages[K]]
) => string;

export function makeBundle(
  locale: string,
  sources: string[],
  allowed?: string[],
) {
  const bundle = new FluentBundle(locale, { useIsolating: false });
  for (const source of sources) {
    const parsed = new FluentResource(source);
    if (allowed) {
      const keep = new Set(allowed);
      parsed.body.splice(
        0,
        parsed.body.length,
        ...parsed.body.filter((entry) => keep.has(entry.id)),
      );
    }
    const errors = bundle.addResource(parsed);
    if (errors.length) throw new Error("Invalid Fluent catalog");
  }
  return bundle;
}

export function translator(
  russian: FluentBundle,
  selected?: FluentBundle,
): Translate {
  return (key, ...params) => {
    for (const bundle of selected ? [selected, russian] : [russian]) {
      const value = bundle.getMessage(key)?.value;
      if (value) {
        const errors: Error[] = [];
        const output = bundle.formatPattern(value, params[0], errors);
        if (!errors.length) return output;
      }
    }
    const fallback = russian.getMessage("errors-unavailable")?.value;
    return fallback ? russian.formatPattern(fallback) : key;
  };
}
