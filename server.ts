import 'dotenv/config';
import path from 'path';
import { staticPlugin } from '@elysia/static';
import { createStandBoardApp, getLiveSessionTracker } from './src/server/app';
import { createFileWorkspaceStore } from './src/server/store';
import { createGeminiService } from './src/server/geminiService';
import { createDefaultWsAuthVerifier } from './src/server/wsAuth';

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

const DATA_FILE = path.resolve(process.cwd(), '.data', 'workspace.json');

async function startServer() {
  const store = createFileWorkspaceStore(DATA_FILE);
  const recovery = store.getRecoveryStatus();
  if (recovery.recoveryMode) {
    console.error(`[StandBoard] RECOVERY MODE ACTIVE: ${recovery.reason}`);
  }

  const gemini = createGeminiService();
  const verifyWsAuth = createDefaultWsAuthVerifier();
  const lugas = process.env.STANDBOARD_LUGAS_SPIKE === '1'
    ? (await import('./src/server/lugasSpike')).startLugasSpike(store, gemini, verifyWsAuth)
    : undefined;
  const app = createStandBoardApp({
    store,
    gemini,
    verifyWsAuth,
    proxyHealthRead: lugas?.proxyHealthRead,
    proxyWorkspaceRead: lugas?.proxyWorkspaceRead,
    proxyTaskWrite: lugas?.proxyTaskWrite,
    proxyStandupMemberWrite: lugas?.proxyStandupMemberWrite,
    proxyReminderMeetWrite: lugas?.proxyReminderMeetWrite,
    proxyLiveRoomWrite: lugas?.proxyLiveRoomWrite,
    proxyAiWrite: lugas?.proxyAiWrite,
  });

  let stopVite: (() => Promise<void>) | undefined;
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        port: 0,
        strictPort: false,
        host: '127.0.0.1',
      },
      appType: 'spa',
    });
    await vite.listen();
    const addr = vite.httpServer?.address();
    const vitePort = typeof addr === 'object' && addr ? addr.port : 5173;
    const viteOrigin = `http://127.0.0.1:${vitePort}`;

    stopVite = () => vite.close();

    app.all('/*', async ({ request }) => {
      const reqUrl = new URL(request.url);
      if (reqUrl.pathname.startsWith('/api') || reqUrl.pathname.startsWith('/ws')) {
        return new Response(JSON.stringify({ error: 'API route not found.' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }

      const targetUrl = `${viteOrigin}${reqUrl.pathname}${reqUrl.search}`;
      const headers = new Headers(request.headers);
      headers.delete('host');

      const proxied = await fetch(targetUrl, {
        method: request.method,
        headers,
        body:
          request.method === 'GET' || request.method === 'HEAD'
            ? undefined
            : await request.arrayBuffer(),
      });

      return new Response(proxied.body, {
        status: proxied.status,
        statusText: proxied.statusText,
        headers: proxied.headers,
      });
    });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      await staticPlugin({
        assets: distDir,
        prefix: '/',
        indexHTML: true,
      })
    );
    app.get('/*', ({ request, set }) => {
      const reqUrl = new URL(request.url);
      if (reqUrl.pathname.startsWith('/api')) {
        set.status = 404;
        return { error: 'API route not found.' };
      }
      return Bun.file(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen({
    port: PORT,
    hostname: '0.0.0.0',
  });

  if (lugas || stopVite) {
    const shutdown = async () => {
      getLiveSessionTracker(app)?.closeAll();
      await Promise.all([stopVite?.(), lugas?.shutdown()]);
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }

  console.log(`StandBoard Elysia 2 server running on http://0.0.0.0:${PORT}`);
  if (lugas) console.log(`StandBoard opt-in Lugas WebSocket proof listening on ${lugas.wsOrigin}`);
}

startServer().catch((err) => {
  console.error('Failed to start StandBoard server:', err);
  process.exit(1);
});
