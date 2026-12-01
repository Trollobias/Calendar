import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

// Load .env via Node.js native env loader (Node 20.6+) without strict dependency on dotenv package
if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile();
  } catch {
    // Optional .env file is not present
  }
}
import { createServer as createViteServer } from 'vite';
import { createApiApp } from './src/server/app.ts';
import { openDatabase, seedInitialDataIfEmpty } from './src/server/db.ts';
import { startBriefingScheduler } from './src/server/scheduler.ts';
import { runWeeklyScrape } from './src/server/scraper/index.ts';

async function bootstrap() {
  const db = openDatabase();
  seedInitialDataIfEmpty(db);

  // Populate weekly swipe queue on startup if unseen queue is empty
  const candCount = db
    .prepare("SELECT COUNT(*) as c FROM scraped_candidates WHERE status = 'unseen' AND deleted_at IS NULL")
    .get() as { c: number };
  if (candCount.c === 0) {
    await runWeeklyScrape(db).catch((err) => {
      console.warn('[startup-scrape] notice:', err instanceof Error ? err.message : err);
    });
  }

  const app = createApiApp(db);
  startBriefingScheduler(db);

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result) {
          next();
          return;
        }
        const code = result.code
          .replace('await wsTransport.connect(handlers);', 'return;')
          .replace('ws.send(JSON.stringify(data));', 'ws?.send(JSON.stringify(data));');
        res.type('application/javascript').send(code);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found. Run npm run build.');
      }
    });
  }

  const port = Number(process.env.PORT ?? 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Calendar Filler & Sorter listening on http://0.0.0.0:${port}`);
  });
}

bootstrap().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
