import { CSRF_HEADER, type ApiResponse, type ErrorCode } from '@shared/api';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode | 'NETWORK_ERROR',
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** Field-level validation messages, keyed by path. */
  fieldErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    if (Array.isArray(this.details)) {
      for (const d of this.details as { path?: string; message?: string }[]) {
        if (d.path && d.message && !out[d.path]) out[d.path] = d.message;
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Tiny external stores (no state library needed)
// ---------------------------------------------------------------------------

let csrfToken: string | null = null;
export const setCsrfToken = (token: string | null) => {
  csrfToken = token;
};

type Listener = () => void;
let connectionLost = false;
/** performance.now() when the device became unreachable (monotonic, unaffected by clock changes). */
let lostSince: number | null = null;
const connectionListeners = new Set<Listener>();
const monoNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export const connectionStore = {
  get: () => connectionLost,
  /** Milliseconds the device has been unreachable (0 when reachable). */
  lostForMs: () => (lostSince === null ? 0 : monoNow() - lostSince),
  subscribe: (l: Listener) => {
    connectionListeners.add(l);
    return () => connectionListeners.delete(l);
  },
  set(value: boolean) {
    if (connectionLost === value) return;
    connectionLost = value;
    lostSince = value ? monoNow() : null;
    connectionListeners.forEach((l) => l());
  },
};

// The browser's own connectivity signal: losing the device's Wi-Fi often shows up here first.
if (typeof window !== 'undefined') {
  window.addEventListener('offline', () => connectionStore.set(true));
}

let unauthorizedHandler: ((code: ErrorCode) => void) | null = null;
export const onAuthError = (handler: (code: ErrorCode) => void) => {
  unauthorizedHandler = handler;
};

// ---------------------------------------------------------------------------

/**
 * Every request has a timeout. Without one, a phone that switched to mobile data kept requests to
 * 192.168.50.1 hanging until the OS gave up (minutes); TanStack Query never started a new fetch
 * meanwhile and the UI froze on the last known state ("Another network operation is in progress").
 */
export const REQUEST_TIMEOUT_MS = { read: 8000, write: 20_000 };

async function request<T>(method: string, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers[CSRF_HEADER] = csrfToken;

  let res: Response;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), method === 'GET' ? REQUEST_TIMEOUT_MS.read : REQUEST_TIMEOUT_MS.write);
  const onAbort = () => timeout.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    res = await fetch(`/api${url}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      signal: timeout.signal,
    });
  } catch (err) {
    // Aborted by the caller (React Query cancelled the query): not a connectivity problem.
    if (signal?.aborted) throw err;
    // The device may be briefly unreachable (e.g. AP channel change). Surface it globally.
    connectionStore.set(true);
    throw new ApiError(0, 'NETWORK_ERROR', 'The device is not reachable. Check that you are still connected to its Wi-Fi.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  connectionStore.set(false);

  let json: ApiResponse<T> | null = null;
  try {
    json = (await res.json()) as ApiResponse<T>;
  } catch {
    /* non-JSON response */
  }
  if (json && json.success) return json.data;

  const error = json && !json.success ? json.error : { code: 'INTERNAL_ERROR' as const, message: `Request failed (${res.status})` };
  if ((error.code === 'UNAUTHORIZED' || error.code === 'PASSWORD_CHANGE_REQUIRED') && !url.startsWith('/auth/login')) {
    unauthorizedHandler?.(error.code);
  }
  throw new ApiError(res.status, error.code, error.message, error.details);
}

export const api = {
  get: <T>(url: string, signal?: AbortSignal) => request<T>('GET', url, undefined, signal),
  post: <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {}),
  patch: <T>(url: string, body: unknown) => request<T>('PATCH', url, body),
  delete: <T>(url: string) => request<T>('DELETE', url),
};

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return 'Something went wrong';
}
