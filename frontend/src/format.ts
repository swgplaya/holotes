import { FluentBundle, FluentResource } from "@fluent/bundle";
import type { Messages } from "./messages.generated.ts";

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
