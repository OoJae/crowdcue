/** One JSON object per line on stdout; errors and warnings on stderr. */
export type LogFields = Record<string, unknown>;
export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** Something that must never happen happened, e.g. a viewer was charged for an effect that didn't fire. */
  anomaly(kind: string, fields?: LogFields): void;
}

const line = (level: string, msg: string, fields?: LogFields) =>
  JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields }, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Error ? v.message : v));

export function consoleLogger(component: string): Logger {
  return {
    info: (msg, f) => console.log(line("info", msg, { component, ...f })),
    warn: (msg, f) => console.error(line("warn", msg, { component, ...f })),
    error: (msg, f) => console.error(line("error", msg, { component, ...f })),
    anomaly: (kind, f) => console.error(line("anomaly", kind, { component, ...f })),
  };
}

/** Collects lines in memory; used by tests to assert that no anomaly was logged. */
export function memoryLogger(): Logger & { lines: Array<{ level: string; msg: string; fields?: LogFields }> } {
  const lines: Array<{ level: string; msg: string; fields?: LogFields }> = [];
  const push = (level: string) => (msg: string, fields?: LogFields) => void lines.push({ level, msg, ...(fields ? { fields } : {}) });
  return { lines, info: push("info"), warn: push("warn"), error: push("error"), anomaly: push("anomaly") };
}
