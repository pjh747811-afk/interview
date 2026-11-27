import type { IncomingMessage, ServerResponse } from 'node:http';
import { app } from '../server/app.ts';

function restoreApiUrl(req: IncomingMessage): void {
  const rawUrl = req.url ?? '/';
  if (rawUrl.startsWith('/api/')) return;

  const candidates = [
    req.headers['x-vercel-original-url'],
    req.headers['x-invoke-path'],
    req.headers['x-forwarded-uri'],
  ];

  for (const candidate of candidates) {
    const value = Array.isArray(candidate) ? candidate[0] : candidate;
    if (typeof value === 'string' && value.startsWith('/api/')) {
      const qIndex = rawUrl.indexOf('?');
      const query = qIndex >= 0 && !value.includes('?') ? rawUrl.slice(qIndex) : '';
      req.url = `${value}${query}`;
      return;
    }
  }
}

export default function handler(req: IncomingMessage, res: ServerResponse) {
  restoreApiUrl(req);
  try {
    return app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
  } catch (err) {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : '서버리스 요청 처리 중 오류가 발생했어요.',
        }),
      );
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}
