/**
 * The services do not share one error envelope: the gateway nests its code under
 * `detail.error_code`, the batch API sends `{"error": "CODE"}`, others use `code`.
 */
export function parseErrorCode(body: string): string | undefined {
  const source = errorFields(body);
  if (!source) return undefined;
  const nested = isRecord(source.error) ? (source.error.code ?? source.error.type) : source.error;
  const code = source.error_code ?? source.code ?? nested;
  return typeof code === "string" && code !== "" ? code : undefined;
}

/** One readable line about a refused request. The whole body stays in the error's `body`. */
export function describeResponse(status: number, body: string): string {
  const source = errorFields(body);
  const nested = isRecord(source?.error) ? source.error.message : undefined;
  const message = source?.message ?? nested;
  const code = parseErrorCode(body);
  // Some messages carry the output of a tool after the first line.
  const text = (typeof message === "string" && message ? message : body).trim().split("\n", 1)[0];
  const short = text && text.length > 300 ? `${text.slice(0, 300)}...` : text;
  return `HTTP ${status}${code ? ` ${code}` : ""}${short ? `: ${short}` : ""}`;
}

function errorFields(body: string): Record<string, unknown> | undefined {
  try {
    const data: unknown = JSON.parse(body);
    if (!isRecord(data)) return undefined;
    return isRecord(data.detail) ? data.detail : data;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
