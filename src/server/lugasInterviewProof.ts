import { defineApp, guard, websocket } from 'lugas';
import type { WsAuthVerifier } from './wsAuth';

export const INTERVIEW_PATH = '/ws/live-interview';

interface MockUpstream {
  echo: (frame: Uint8Array) => Uint8Array;
  close: () => void;
}

export function createLugasInterviewProof(
  verifyWsAuth: WsAuthVerifier,
  openUpstream: () => MockUpstream
) {
  const auth = guard({
    name: 'standboard-interview-auth',
    handler: async ({ request }) => {
      const result = await verifyWsAuth({
        originHeader: request.headers.get('origin'),
        hostHeader: request.headers.get('host'),
        token: new URL(request.url).searchParams.get('token') ?? undefined,
      });
      if (!result.authorized) {
        return Response.json({ error: result.error || 'Unauthorized to open Gemini Live voice interview.' }, {
          status: result.status ?? 401,
        });
      }
      return {};
    },
  });

  const active = new Map<Bun.ServerWebSocket<unknown>, MockUpstream>();
  const app = defineApp({
    routes: {
      [INTERVIEW_PATH]: {
        GET: websocket({
          before: [auth],
          open(ws) {
            ws.binaryType = 'uint8array';
            active.set(ws, openUpstream());
          },
          message(ws, frame) {
            const upstream = active.get(ws);
            if (!upstream) return;
            if (typeof frame === 'string') {
              ws.close(1003, 'expected binary audio');
              return;
            }
            const sent = ws.send(upstream.echo(frame));
            if (sent <= 0) ws.close(1013, 'echo could not keep up');
          },
          close(ws) {
            const upstream = active.get(ws);
            active.delete(ws);
            upstream?.close();
          },
        }),
      },
    },
  });
  return { app, activeCount: () => active.size };
}
