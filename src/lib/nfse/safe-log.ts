const SENSITIVE =
  /(password|senha|certificate|certificado|authorization|bearer|pfx|pem|private.?key)/i;

export function redact(value: unknown): unknown {
  if (typeof value === "string") {
    if (SENSITIVE.test(value) || value.includes("BEGIN ") || value.length > 5000) {
      return "[redacted]";
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE.test(k) ? "[redacted]" : redact(v);
    }
    return out;
  }
  return value;
}

export function safeErrorMessage(error: unknown) {
  return describeError(error).message;
}

const PEM = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;

export type ErrorReport = {
  message: string;
  status: number;
  code?: string;
  name?: string;
  details?: unknown;
  /** HTTP status devolvido pela SEFIN, quando a falha veio de lá. */
  sefinStatus?: number;
  bodyLength?: number;
  logContext?: Record<string, unknown>;
};

function scrubString(value: string) {
  const clean = value
    .replace(PEM, "[redacted-pem]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\/[^\s]+\.pfx/gi, "[cert-path]");
  return clean.length > 2000 ? `${clean.slice(0, 2000)}…` : clean;
}

export function clampForLog(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrubString(value);
  if (typeof value === "number" || typeof value === "boolean" || value == null) {
    return value;
  }
  if (depth >= 5) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => clampForLog(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      out[key] = SENSITIVE.test(key) ? "[redacted]" : clampForLog(item, depth + 1);
    }
    return out;
  }
  return scrubString(String(value));
}

function sefinParts(parsed: unknown): string[] {
  if (!parsed || typeof parsed !== "object") return [];
  const root = parsed as Record<string, unknown>;
  const erros = root.erros ?? root.Erros ?? root.erro ?? root.errors;
  const list = Array.isArray(erros) ? erros : erros ? [erros] : [];
  const parts: string[] = [];

  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      parts.push(item.trim());
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const code = row.Codigo ?? row.codigo ?? row.code ?? row.cStat;
    const desc =
      row.Descricao ??
      row.descricao ??
      row.mensagem ??
      row.Mensagem ??
      row.xMotivo ??
      row.message ??
      row.Message;
    const extra = row.Complemento ?? row.complemento ?? row.detalhe ?? row.Detalhe;
    const bit = [code, desc, extra]
      .filter((part) => part != null && String(part).trim())
      .map((part) => String(part).trim())
      .join(" — ");
    if (bit) parts.push(bit);
  }

  if (parts.length === 0) {
    const motivo =
      root.xMotivo ?? root.mensagem ?? root.Mensagem ?? root.message ?? root.Message;
    if (typeof motivo === "string" && motivo.trim() && !/^bad request$/i.test(motivo.trim())) {
      parts.push(motivo.trim());
    }
  }

  return parts;
}

function asRecord(error: unknown): Record<string, unknown> {
  if (error && typeof error === "object") return error as Record<string, unknown>;
  return {};
}

/**
 * Mensagem utilizável para resposta HTTP e log.
 * O SDK guarda o corpo da SEFIN em `body` e só põe "Erro 400: Bad Request" em `message`.
 */
export function describeError(error: unknown): ErrorReport {
  if (!(error instanceof Error)) {
    return { message: scrubString(String(error)), status: 500 };
  }

  const obj = asRecord(error);
  const fallback = scrubString(error.message || error.name || "Erro interno");
  const explicitStatus = typeof obj.status === "number" ? obj.status : undefined;
  const code = typeof obj.code === "string" ? obj.code : undefined;
  const logContext =
    obj.logContext && typeof obj.logContext === "object"
      ? (clampForLog(obj.logContext) as Record<string, unknown>)
      : undefined;
  const attachedDetails = "details" in obj ? clampForLog(obj.details) : undefined;
  const body = typeof obj.body === "string" ? obj.body : undefined;
  const statusCode = typeof obj.statusCode === "number" ? obj.statusCode : undefined;

  if (body !== undefined || error.name === "NfseApiError") {
    let parsed: unknown;
    if (body?.trim()) {
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = body;
      }
    }
    const parts = sefinParts(parsed);
    const message = parts.length
      ? scrubString(`SEFIN recusou: ${parts.join("; ")}`)
      : body?.trim()
        ? scrubString(`${fallback} — ${body.trim()}`)
        : fallback;
    const sefinStatus = statusCode;
    const status =
      explicitStatus ??
      (sefinStatus && sefinStatus >= 400 && sefinStatus < 500 ? sefinStatus : 502);
    return {
      message,
      status,
      code: code ?? "SEFIN",
      name: error.name,
      details: parsed !== undefined ? clampForLog(parsed) : attachedDetails,
      sefinStatus,
      bodyLength: body?.length ?? 0,
      logContext,
    };
  }

  if (error.name === "DpsValidationError") {
    const errors = Array.isArray(obj.errors) ? obj.errors.map(String) : undefined;
    return {
      message: fallback,
      status: explicitStatus ?? 400,
      code: code ?? "DPS_INVALID",
      name: error.name,
      details: errors ?? attachedDetails,
      logContext,
    };
  }

  if (error instanceof SyntaxError) {
    return {
      message: "JSON inválido no corpo da requisição",
      status: 400,
      code: "BAD_JSON",
      name: error.name,
      details: fallback,
      logContext,
    };
  }

  if (code === "CIRCUIT_OPEN") {
    return {
      message: fallback,
      status: explicitStatus ?? 503,
      code,
      name: error.name,
      details: attachedDetails,
      logContext,
    };
  }

  return {
    message: fallback,
    status: explicitStatus ?? 500,
    code,
    name: error.name,
    details: attachedDetails,
    logContext,
  };
}

/** Rejeição de negócio (DPS/SEFIN/ADN 4xx) não é queda do serviço. */
export function isUpstreamOutage(error: unknown) {
  const report = describeError(error);
  if (report.sefinStatus && report.sefinStatus < 500) return false;
  if (report.code === "ADN" && report.status < 500) return false;
  if (report.code === "DPS_INVALID" || report.code === "BAD_JSON") return false;
  if (report.status >= 400 && report.status < 500) return false;
  return true;
}
