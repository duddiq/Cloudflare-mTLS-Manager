/**
 * Parse a fetch Response as JSON without ever surfacing a JSON parse error.
 *
 * If the body is not JSON (e.g. a plain-text "Internal Server Error" from the
 * runtime), the text is returned as `{ error: "HTTP <status>: <text>" }` so
 * callers that read `.error` report the real cause.
 */
export async function readJson<T>(res: Response): Promise<T> {
  const contentType = res.headers.get('content-type') || '';
  if (contentType.toLowerCase().includes('json')) {
    try {
      return (await res.json()) as T;
    } catch {
      return { error: `HTTP ${res.status}: invalid JSON response body` } as T;
    }
  }
  let text = '';
  try {
    text = (await res.text()).trim();
  } catch {
    // ignore body read errors
  }
  return { error: `HTTP ${res.status}: ${text || res.statusText || 'empty response'}` } as T;
}
