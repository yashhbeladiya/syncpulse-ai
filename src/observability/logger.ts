import { env } from "../config/env.js";

type Level = "debug" | "info" | "warn" | "error";
type Meta = Record<string, unknown>;

/**
 * Structured JSON logger. One line per event, machine-parseable — the baseline
 * for any real observability story (log aggregation, metrics, tracing later).
 */
function emit(level: Level, msg: string, meta?: Meta): void {
  const entry = { ts: new Date().toISOString(), level, msg, ...(meta ?? {}) };
  const line = JSON.stringify(entry);
  if (level === "error" || level === "warn") {
    console.error(line);
  } else {
    console.log(line);
  }
}

export const logger = {
  debug: (msg: string, meta?: Meta): void => {
    if (env.NODE_ENV === "development") emit("debug", msg, meta);
  },
  info: (msg: string, meta?: Meta): void => emit("info", msg, meta),
  warn: (msg: string, meta?: Meta): void => emit("warn", msg, meta),
  error: (msg: string, meta?: Meta): void => emit("error", msg, meta),
};
