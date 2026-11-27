import type express from 'express';

const DEFAULT_SERVERLESS_STREAM_WINDOW_MS = 8000;
const MIN_SERVERLESS_STREAM_WINDOW_MS = 4000;
const MAX_SERVERLESS_STREAM_WINDOW_MS = 45000;

export function isServerlessRuntime(): boolean {
  return Boolean(
    process.env.VERCEL ||
      process.env.VERCEL_ENV ||
      process.env.VERCEL_REGION ||
      process.env.NOW_REGION ||
      process.env.AWS_LAMBDA_FUNCTION_NAME,
  );
}

export function getServerlessStreamWindowMs(): number {
  const configured = Number(process.env.SSE_STREAM_DURATION_MS);
  if (!Number.isFinite(configured) || configured <= 0) {
    return DEFAULT_SERVERLESS_STREAM_WINDOW_MS;
  }
  return Math.max(
    MIN_SERVERLESS_STREAM_WINDOW_MS,
    Math.min(MAX_SERVERLESS_STREAM_WINDOW_MS, Math.round(configured)),
  );
}

export function parseLastEventId(req: express.Request): number {
  const rawHeader = req.header('last-event-id');
  const rawQuery = typeof req.query.since === 'string' ? req.query.since : '';
  const candidate = (rawHeader || rawQuery || '').trim();
  if (!candidate) return 0;
  const num = Number(candidate);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

function flushResponse(res: express.Response): void {
  const maybeFlushable = res as express.Response & { flush?: () => void };
  if (typeof maybeFlushable.flush === 'function') {
    try {
      maybeFlushable.flush();
    } catch {
      // Ignore flush errors on closed sockets
    }
  }
}

export interface SseSession {
  readonly closed: boolean;
  sendEvent: (event: string, data: unknown, id?: string | number) => boolean;
  sendPing: () => boolean;
  close: (reconnectReason?: string) => void;
  onClose: (listener: () => void) => void;
}

export function openSseSession(
  req: express.Request,
  res: express.Response,
  options?: { retryMs?: number },
): SseSession {
  const retryMs = Math.max(500, Math.min(30000, Math.round(options?.retryMs ?? 2000)));
  let isClosed = false;
  const closeListeners = new Set<() => void>();

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, no-transform, must-revalidate');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Encoding', 'none');
  res.flushHeaders?.();

  const safeWrite = (chunk: string): boolean => {
    if (isClosed || res.writableEnded || res.destroyed) {
      cleanup();
      return false;
    }
    try {
      res.write(chunk);
      flushResponse(res);
      return true;
    } catch {
      cleanup();
      return false;
    }
  };

  const cleanup = () => {
    if (isClosed) return;
    isClosed = true;
    for (const listener of closeListeners) {
      try {
        listener();
      } catch {
        // Ignore cleanup listener errors
      }
    }
    closeListeners.clear();
  };

  req.on('close', cleanup);
  req.on('aborted', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);

  safeWrite(`retry: ${retryMs}\n: stream-open\n\n`);

  return {
    get closed() {
      return isClosed;
    },
    sendEvent(event: string, data: unknown, id?: string | number): boolean {
      const idLine = id !== undefined ? `id: ${String(id)}\n` : '';
      return safeWrite(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    sendPing(): boolean {
      return safeWrite(': ping\n\n');
    },
    close(reconnectReason?: string) {
      if (isClosed) return;
      if (reconnectReason && !res.writableEnded && !res.destroyed) {
        try {
          res.write(
            `event: reconnect\ndata: ${JSON.stringify({ reason: reconnectReason, retryMs })}\n\n`,
          );
          flushResponse(res);
        } catch {
          // Ignore write errors before ending
        }
      }
      cleanup();
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // Ignore end errors
        }
      }
    },
    onClose(listener: () => void) {
      if (isClosed) {
        listener();
        return;
      }
      closeListeners.add(listener);
    },
  };
}

export function runServerlessSseWindow(
  session: SseSession,
  options?: {
    windowMs?: number;
    pollIntervalMs?: number;
    pingIntervalMs?: number;
    onPoll?: () => Promise<void> | void;
  },
): void {
  if (session.closed) return;

  const windowMs = options?.windowMs ?? getServerlessStreamWindowMs();
  const pollIntervalMs = Math.max(500, options?.pollIntervalMs ?? 1500);
  const pingIntervalMs = Math.max(1000, options?.pingIntervalMs ?? 3000);

  let polling = false;
  const pollTimer = options?.onPoll
    ? setInterval(() => {
        if (session.closed || polling) return;
        polling = true;
        Promise.resolve(options.onPoll?.())
          .catch(() => {
            // Keep stream alive across transient storage read glitches
          })
          .finally(() => {
            polling = false;
          });
      }, pollIntervalMs)
    : null;

  const pingTimer = setInterval(() => {
    if (!session.sendPing()) {
      session.close();
    }
  }, pingIntervalMs);

  const windowTimer = setTimeout(() => {
    session.close('window_elapsed');
  }, windowMs);

  session.onClose(() => {
    if (pollTimer) clearInterval(pollTimer);
    clearInterval(pingTimer);
    clearTimeout(windowTimer);
  });
}
