// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

export interface BuildInfo {
  version: string;
  buildId: string;
  sourceSetId: string;
  sourceSha256: string;
  license: "AGPL-3.0-only";
  sourceUrl: string;
}

function sourceOfferUrl(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    Array.from(value).some((character) => {
      const codePoint = character.codePointAt(0)!;
      return (
        codePoint <= 0x20 ||
        (codePoint >= 0x7f && codePoint <= 0x9f) ||
        character === "\\"
      );
    })
  ) {
    return false;
  }
  if (value.startsWith("/") && !value.startsWith("//")) return true;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname.length > 0 &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function parseBuildInfo(value: unknown): BuildInfo {
  if (typeof value !== "object" || value === null) {
    throw new Error("Invalid build metadata");
  }
  const metadata = value as Record<string, unknown>;
  if (
    typeof metadata.version !== "string" ||
    !metadata.version.trim() ||
    metadata.version.length > 128 ||
    !digest(metadata.buildId) ||
    !digest(metadata.sourceSetId) ||
    !digest(metadata.sourceSha256) ||
    metadata.license !== "AGPL-3.0-only" ||
    !sourceOfferUrl(metadata.sourceUrl)
  ) {
    throw new Error("Invalid build metadata");
  }
  return {
    version: metadata.version,
    buildId: metadata.buildId,
    sourceSetId: metadata.sourceSetId,
    sourceSha256: metadata.sourceSha256,
    license: "AGPL-3.0-only",
    sourceUrl: metadata.sourceUrl,
  };
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
