export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function resolveSubpathApiUrl(url: string): string | null {
  if (!url.startsWith('/api/')) return null;
  const baseUrl = import.meta.env?.BASE_URL ?? '/';
  if (!baseUrl || baseUrl === '/') return null;
  return `${baseUrl.replace(/\/$/, '')}${url}`;
}

function isRetryableGatewayStatus(status: number, hasJsonData: boolean): boolean {
  if (status === 404 && !hasJsonData) return true;
  if ((status === 502 || status === 503 || status === 504) && !hasJsonData) return true;
  return false;
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const method = (init?.method ?? 'GET').toUpperCase();
  const isIdempotentGet = method === 'GET' || method === 'HEAD';

  const runFetch = async (targetUrl: string): Promise<{ response: Response; data: unknown }> => {
    const controller = init?.signal ? null : new AbortController();
    const timeoutId = controller ? window.setTimeout(() => controller.abort(), 55000) : null;
    try {
      const response = await fetch(targetUrl, {
        credentials: 'same-origin',
        ...init,
        headers,
        signal: init?.signal ?? controller?.signal,
      });
      const contentType = response.headers.get('content-type') ?? '';
      const data = contentType.includes('application/json')
        ? await response.json().catch(() => null)
        : null;
      return { response, data };
    } finally {
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    }
  };

  let attemptResult: { response: Response; data: unknown };
  try {
    attemptResult = await runFetch(url);
  } catch (err) {
    if (!isIdempotentGet || init?.signal?.aborted) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new ApiError(504, '서버 응답 시간이 초과되었어요(504). 잠시 후 다시 시도해 주세요.');
      }
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    attemptResult = await runFetch(url);
  }

  // Retry once if a non-JSON 404 or transient 502/503/504 gateway response occurs
  if (
    !attemptResult.response.ok &&
    isRetryableGatewayStatus(attemptResult.response.status, Boolean(attemptResult.data)) &&
    !init?.signal?.aborted
  ) {
    const altUrl = resolveSubpathApiUrl(url);
    await new Promise((resolve) => setTimeout(resolve, 450));
    attemptResult = await runFetch(altUrl ?? url);
  }

  const { response, data } = attemptResult;

  if (!response.ok) {
    const rawError =
      data && typeof data === 'object' ? (data as { error?: unknown }).error : undefined;
    const serverMsg = typeof rawError === 'string' && rawError ? rawError : '';
    const message =
      serverMsg ||
      (response.status === 404
        ? 'API 서버 응답 경로를 찾지 못했어요(404). 페이지를 새로고침한 뒤 다시 시도해 주세요.'
        : response.status === 504
        ? '서버리스 함수 응답 시간을 초과했어요(504). 잠시 후 다시 시도해 주세요.'
        : response.status === 502 || response.status === 503
        ? '서버 연결이 일시적으로 지연되고 있어요. 잠시 후 다시 시도해 주세요.'
        : `요청을 처리하지 못했어요. (${response.status})`);
    throw new ApiError(response.status, message);
  }
  return data as T;
}

export const demoStore = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  },
  set<T>(key: string, value: T, silent = false): void {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      if (!silent && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('research-store-change', { detail: { key } }));
      }
    } catch {
      // Ignore quota or storage restriction errors
    }
  },
};
