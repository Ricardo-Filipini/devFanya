import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { api } from './app.js';
import { harnessStorage } from './services/harnessStorage.js';
import { REPO_ROOT } from './services/fsUtils.js';

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.argv.includes('--prod') || process.env.NODE_ENV === 'production';
const DIST_DIR = resolve(REPO_ROOT, 'dist');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

async function serveStaticDist(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const urlPath = (req.url || '/').split('?')[0];
  const normalizedPath = urlPath === '/' ? '/index.html' : urlPath;
  const candidate = resolve(DIST_DIR, `.${normalizedPath}`);

  if (candidate.startsWith(DIST_DIR)) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        const content = await readFile(candidate);
        const mime = MIME_TYPES[extname(candidate).toLowerCase()] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime });
        res.end(content);
        return;
      }
    } catch {
      // fall through to SPA index.html
    }
  }

  try {
    const indexHtml = await readFile(resolve(DIST_DIR, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(indexHtml);
  } catch {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Frontend build não encontrado em dist/. Rode "npm run build" primeiro.');
  }
}

async function startServer(): Promise<void> {
  await harnessStorage.ensureWorkspaceBootstrap();

  // Direct Hono listener for /api/* — zero buffering for SSE streams
  const apiListener = getRequestListener(api.fetch);

  let viteMiddlewares: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;
  let viteClose: (() => Promise<void>) | null = null;

  const server = createHttpServer((req, res) => {
    const url = req.url || '/';
    if (url === '/api' || url.startsWith('/api/') || url.startsWith('/api?')) {
      void apiListener(req, res);
      return;
    }

    if (viteMiddlewares) {
      viteMiddlewares(req, res);
      return;
    }

    void serveStaticDist(req, res);
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server },
      },
      appType: 'spa',
    });
    viteMiddlewares = (req, res) => {
      vite.middlewares(req, res);
    };
    viteClose = () => vite.close();
  }

  server.listen(PORT, () => {
    const mode = IS_PROD ? 'production' : 'development (Vite middleware)';
    console.log(`[FANYA] Servidor pronto em http://localhost:${PORT} (${mode})`);
  });

  const shutdown = async () => {
    server.close();
    if (viteClose) {
      await viteClose();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}

startServer().catch((err) => {
  console.error('[FANYA] Falha ao iniciar servidor:', err);
  process.exit(1);
});
