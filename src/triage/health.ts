import { createServer, type Server } from 'node:http';
import type { Logger } from 'pino';

/**
 * GET /health answers 200 while the process runs, so a platform keeps a not-yet-linked service up long
 * enough to show its pairing code. The body says whether WhatsApp is connected and what is configured.
 */
export function startHealthServer(port: number, report: () => Record<string, unknown>, logger: Logger): Server {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url?.split('?')[0] === '/health') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ status: 'ok', ...report() }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  server.on('error', (e) => logger.error({ err: e }, 'health server failed'));
  server.listen(port, () => logger.info(`health check on http://localhost:${port}/health`));
  return server;
}
