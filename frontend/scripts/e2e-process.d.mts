// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

type Budget = { deadline: number; signal: AbortSignal };
type Result = {
  phase: string;
  outcome: string;
  code: number | null;
  signal: string | null;
  durationMs: number;
  closed: boolean;
  stdout: string;
  stderr: string;
};

export function stage(ms: number, parent?: Budget): Budget;
export function processError(result: Result): Error;
export function execute(
  executable: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    limit?: number;
    joinedGroup?: boolean;
    onResult?: (result: Result) => void | Promise<void>;
  },
  budget: Budget,
  phase: string,
): Promise<Result>;
