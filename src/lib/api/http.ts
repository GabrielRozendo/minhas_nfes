import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth/session";
import { log, runWithLogContext } from "@/lib/log";
import { describeError } from "@/lib/nfse/safe-log";

export async function withApiAuth(
  request: Request,
  handler: () => Promise<Response>,
) {
  const requestId = randomUUID();
  const url = new URL(request.url);
  const started = Date.now();
  const quiet = url.pathname === "/api/health";
  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || undefined;

  return runWithLogContext(
    { requestId, method: request.method, path: url.pathname },
    async () => {
      const auth = await requireAuth(request);
      if (!auth.ok) {
        log.warn("api.unauthorized", { ms: Date.now() - started });
        const response = NextResponse.json(
          { error: "Unauthorized", requestId },
          { status: 401 },
        );
        response.headers.set("x-request-id", requestId);
        return response;
      }

      try {
        const response = await handler();
        response.headers.set("x-request-id", requestId);
        if (!quiet) {
          log.info("api.ok", {
            status: response.status,
            ms: Date.now() - started,
            idempotencyKey,
          });
        }
        return response;
      } catch (error) {
        const report = describeError(error);
        log.error("api.error", {
          status: report.status,
          code: report.code,
          name: report.name,
          message: report.message,
          details: report.details,
          sefinStatus: report.sefinStatus,
          bodyLength: report.bodyLength,
          ...report.logContext,
          idempotencyKey,
          ms: Date.now() - started,
          stack: report.status >= 500 ? error instanceof Error ? error.stack : undefined : undefined,
        });
        const response = NextResponse.json(
          {
            error: report.message,
            code: report.code,
            details: report.details,
            requestId,
          },
          { status: report.status },
        );
        response.headers.set("x-request-id", requestId);
        return response;
      }
    },
  );
}

export function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status });
}

export function requireIdempotencyKey(request: Request) {
  const key =
    request.headers.get("idempotency-key") ||
    request.headers.get("Idempotency-Key");
  if (!key?.trim()) {
    const err = new Error("Header Idempotency-Key é obrigatório");
    (err as Error & { status: number }).status = 400;
    (err as Error & { code: string }).code = "IDEMPOTENCY_KEY";
    throw err;
  }
  return key.trim();
}
