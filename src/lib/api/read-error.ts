export async function readApiBody(res: Response): Promise<Record<string, unknown>> {
  const raw = await res.text();
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { error: raw.slice(0, 1500) };
  } catch {
    return { error: raw.slice(0, 1500) };
  }
}

export function apiErrorMessage(
  data: Record<string, unknown>,
  status: number,
  fallback: string,
) {
  const message =
    typeof data.error === "string" && data.error.trim()
      ? data.error.trim()
      : `${fallback} (HTTP ${status})`;
  const requestId = typeof data.requestId === "string" ? data.requestId : "";
  return requestId ? `${message}\nrequestId: ${requestId}` : message;
}
