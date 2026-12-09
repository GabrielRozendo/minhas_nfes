import { AsyncLocalStorage } from "node:async_hooks";
import { writeSync } from "node:fs";
import { clampForLog } from "@/lib/nfse/safe-log";

type Level = "info" | "warn" | "error";

type LogContext = {
  requestId: string;
  method?: string;
  path?: string;
};

const storage = new AsyncLocalStorage<LogContext>();

export function runWithLogContext<T>(ctx: LogContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

function emit(level: Level, line: string) {
  const fd = level === "error" ? 2 : 1;
  try {
    writeSync(fd, `${line}\n`);
  } catch {
    // stdout/stderr indisponível não pode derrubar a requisição
  }
}

function write(level: Level, msg: string, fields?: Record<string, unknown>) {
  const ctx = storage.getStore();
  const payload = {
    ts: new Date().toISOString(),
    level,
    msg,
    requestId: ctx?.requestId,
    method: ctx?.method,
    path: ctx?.path,
    ...(fields ? (clampForLog(fields) as Record<string, unknown>) : {}),
  };
  try {
    emit(level, JSON.stringify(payload));
  } catch {
    emit(level, JSON.stringify({ ts: payload.ts, level, msg, error: "log_serialize_failed" }));
  }
}

export const log = {
  info(msg: string, fields?: Record<string, unknown>) {
    write("info", msg, fields);
  },
  warn(msg: string, fields?: Record<string, unknown>) {
    write("warn", msg, fields);
  },
  error(msg: string, fields?: Record<string, unknown>) {
    write("error", msg, fields);
  },
};
