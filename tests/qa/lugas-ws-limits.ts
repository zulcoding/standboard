import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { websocket } from 'lugas';
import { createStandBoardApp, getLiveSessionTracker } from '../../src/server/app';
import { LIVE_INTERVIEW_PATH, LIVE_TRANSCRIBE_PATH } from '../../src/server/liveSockets';
import { createLugasLiveSockets } from '../../src/server/lugasLiveSockets';
import { createLugasSpikeApp, startLugasSpike } from '../../src/server/lugasSpike';
import { createMemoryWorkspaceStore } from '../../src/server/store';
import { createFixtureVerifier, createMockLiveProvider, FIXTURE_TOKEN, openFixtureSocket, waitFor } from './live-ws-fixture';

const MIB = 1024 * 1024;
const MAX_IDLE_MS = 145_000;
const livePaths = [LIVE_INTERVIEW_PATH, LIVE_TRANSCRIBE_PATH] as const;
const transportNames = ['elysia', 'lugas'] as const;
type Transport = typeof transportNames[number];

function start(transport: Transport, observe?: (socket: Bun.ServerWebSocket<unknown>) => void) {
  const store = createMemoryWorkspaceStore();
  const verifyWsAuth = createFixtureVerifier();
  const mock = createMockLiveProvider();
  if (transport === 'lugas') {
    if (observe) {
      const live = createLugasLiveSockets(mock.gemini, verifyWsAuth);
      const interview = live.routes[LIVE_INTERVIEW_PATH].GET;
      const listener = createLugasSpikeApp(store, mock.gemini, undefined, {
        ...live.routes,
        [LIVE_INTERVIEW_PATH]: { GET: websocket({
          ...interview,
          open(socket, context) {
            observe(socket);
            return interview.open?.(socket, context);
          },
        }) },
      }).serve({ hostname: '127.0.0.1', port: 0 });
      return { origin: listener.url.origin, tracker: live.tracker, mock, stop: () => listener.lugasLifecycle.shutdown() };
    }
    const sidecar = startLugasSpike(store, mock.gemini, verifyWsAuth);
    return { origin: sidecar.wsOrigin, tracker: sidecar.liveSessionTracker, mock, stop: sidecar.shutdown };
  }
  const app = createStandBoardApp({ store, gemini: mock.gemini, verifyWsAuth });
  app.listen({ hostname: '127.0.0.1', port: 0 });
  const tracker = getLiveSessionTracker(app)!;
  return { origin: app.server!.url.origin, tracker, mock, stop: async () => { tracker.closeAll(); await app.stop(true); } };
}

function jsonFrame(bytes: number) {
  const overhead = JSON.stringify({ audio: '' }).length;
  const padding = (bytes - overhead) % 4;
  return JSON.stringify({ audio: 'A'.repeat(bytes - overhead - padding) }) + ' '.repeat(padding);
}

async function frameBounds(transport: Transport, path: string) {
  const fixture = start(transport);
  const client = openFixtureSocket(fixture.origin, path);
  try {
    await client.ready();
    const json: Array<{ bytes: number; forwarded: boolean; code?: number }> = [];
    const sizes = transport === 'elysia' ? [2 * MIB, 2 * MIB + 1] : [2 * MIB, 2 * MIB + 1, 4 * MIB + 1];
    for (const bytes of sizes) {
      const session = fixture.mock.opened[0];
      const input = jsonFrame(bytes);
      assert.equal(Buffer.byteLength(input), bytes);
      const oldCount = session.calls.length;
      client.socket.send(input);
      await waitFor(() => session.calls.length > oldCount || client.closes.length, 'message forwarded or closed', 5_000);
      const forwarded = session.calls.length > oldCount;
      if (forwarded) assert.equal(session.calls.at(-1)?.audio?.data, JSON.parse(input).audio);
      else assert.equal(bytes, 2 * MIB + 1);
      json.push({ bytes, forwarded, code: client.closes[0]?.code });
      if (!forwarded) break;
    }
    assert.deepEqual(json.map(({ forwarded }) => forwarded), transport === 'elysia' ? [true, false] : [true, true, true]);
    if (transport === 'elysia') {
      await waitFor(() => fixture.tracker.activeCount() === 0, 'frame-limit disconnect');
      assert.equal(fixture.mock.opened[0].closes, 1);
    }
    console.log(JSON.stringify({ probe: 'json-frame', transport, path, json }));
  } finally { await fixture.stop(); }
}

async function binaryBounds() {
  const fixture = start('lugas');
  const client = openFixtureSocket(fixture.origin, LIVE_INTERVIEW_PATH, { audioFormat: 'binary' });
  try {
    await client.ready();
    const sizes = [2 * MIB, 2 * MIB + 1, 4 * MIB + 1];
    for (const [index, size] of sizes.entries()) {
      const frame = Buffer.alloc(size, 0xe6);
      frame.writeUInt32LE(index);
      frame[size - 1] = 0x00;
      client.socket.send(frame);
      await waitFor(() => fixture.mock.opened[0].calls.length > index, 'binary input', 5_000);
      const audio = fixture.mock.opened[0].calls[index].audio!.data;
      assert.equal(Buffer.from(audio, 'base64').compare(frame), 0);
      fixture.mock.interviews[0].onAudio(audio);
      await waitFor(() => client.frames.length > index + 1, 'binary output', 5_000);
      const output = client.frames[index + 1];
      assert(output instanceof ArrayBuffer);
      assert.equal(Buffer.from(output).compare(frame), 0);
    }
    console.log(JSON.stringify({ probe: 'binary-round-trip', transport: 'lugas', sizes, byteExact: true }));
  } finally { await fixture.stop(); }
}

async function concurrency(transport: Transport) {
  const fixture = start(transport);
  const started = performance.now();
  const count = 8;
  const clients = Array.from({ length: count }, (_, index) => openFixtureSocket(fixture.origin, livePaths[index % 2]));
  const audio = clients.map((_, index) => Buffer.from([index, 255, 0, 12]).toString('base64'));
  try {
    await Promise.all(clients.map((client) => client.ready()));
    const peak = fixture.tracker.activeCount();
    assert.equal(peak, count);
    assert.equal(fixture.mock.opened.filter(({ kind }) => kind === 'interview').length, 4);
    assert.equal(fixture.mock.opened.filter(({ kind }) => kind === 'transcribe').length, 4);
    clients.forEach((client, index) => client.send({ audio: audio[index] }));
    await waitFor(() => fixture.mock.opened.every(({ calls }) => calls.length === 1), 'all concurrent inputs');
    assert.deepEqual(fixture.mock.opened.map(({ calls }) => calls[0].audio?.data).sort(), audio.sort());
    clients.forEach((client) => client.terminate());
    await waitFor(() => fixture.tracker.activeCount() === 0, 'all concurrent sessions closed');
    assert(fixture.mock.opened.every(({ closes }) => closes === 1));
    console.log(JSON.stringify({ probe: 'concurrency', transport, peak, ended: 0, elapsedMs: Math.round(performance.now() - started) }));
  } finally { await fixture.stop(); }
}

function tcpSendQueue(origin: string) {
  const hex = Number(new URL(origin).port).toString(16).toUpperCase().padStart(4, '0');
  const tcp = readFileSync('/proc/net/tcp', 'utf8').split('\n').slice(1);
  const socket = tcp.map((line) => line.trim().split(/\s+/))
    .find((columns) => columns[1]?.endsWith(`:${hex}`) && columns[3] === '01');
  return socket ? parseInt(socket[4].split(':')[0], 16) : 0;
}

async function slowPeer(transport: Transport) {
  let nativeSocket: Bun.ServerWebSocket<unknown> | undefined;
  const fixture = start(transport, (socket) => { nativeSocket = socket; });
  const client = openFixtureSocket(fixture.origin, LIVE_INTERVIEW_PATH);
  const count = 384;
  const pcm = Buffer.alloc(64 * 1024, 0x7e);
  try {
    await client.ready();
    assert.equal(fixture.tracker.activeCount(), 1);
    client.pause();
    const rssStart = process.memoryUsage.rss();
    let rssPeak = rssStart;
    let tcpPeak = 0;
    let bunPeak: number | undefined;
    const sample = () => {
      rssPeak = Math.max(rssPeak, process.memoryUsage.rss());
      tcpPeak = Math.max(tcpPeak, tcpSendQueue(fixture.origin));
      if (nativeSocket) bunPeak = Math.max(bunPeak ?? 0, nativeSocket.getBufferedAmount());
    };
    let jsonBytes = 0;
    for (let index = 0; index < count; index += 1) {
      pcm.writeUInt32LE(index);
      const audio = pcm.toString('base64');
      jsonBytes += audio.length + '{"type":"audio","audio":""}'.length;
      fixture.mock.interviews[0].onAudio(audio);
      if ((index + 1) % 16 === 0) {
        await Bun.sleep(5);
        sample();
      }
    }
    await Bun.sleep(250);
    sample();
    const framesWhilePaused = client.frames.length - 1;
    assert.equal(framesWhilePaused, 0);
    client.resume();
    await Bun.sleep(1_500);
    const deliveredWithin1500Ms = client.frames.length - 1;
    fixture.mock.interviews[0].onOutputTranscript('end-of-burst marker');
    await waitFor(() => client.frames.at(-1) === '{"type":"outputTranscript","text":"end-of-burst marker"}', 'same-socket delivery marker');
    const delivered = client.frames.slice(1, -1).map((frame) => {
      const message = JSON.parse(String(frame));
      assert.equal(message.type, 'audio');
      return Buffer.from(message.audio.slice(0, 8), 'base64').readUInt32LE();
    });
    assert(delivered.length > 0 && delivered.length <= count);
    assert(delivered.every((index, offset) => index < count && (offset === 0 || index > delivered[offset - 1])));
    const openAfterResume = client.socket.readyState === WebSocket.OPEN;
    client.terminate();
    await waitFor(() => fixture.tracker.activeCount() === 0, 'slow peer cleanup');
    assert.equal(fixture.mock.opened[0].closes, 1);
    console.log(JSON.stringify({
      probe: 'slow-peer', transport, attemptedFrames: count, pcmBytes: count * pcm.length, jsonBytes,
      framesWhilePaused, deliveredWithin1500Ms, deliveredBeforeMarker: delivered.length,
      missingBeforeMarker: count - delivered.length, lastDeliveredIndex: delivered.at(-1),
      openAfterResume, tcpPeak, bunPeak, rssStart, rssPeak, rssDelta: rssPeak - rssStart,
    }));
  } finally { await fixture.stop(); }
}

async function silentPeer(origin: string, path: string) {
  const url = new URL(`${path}?token=${FIXTURE_TOKEN}`, origin);
  url.protocol = 'http:';
  return new Promise<{ destroy: () => void; ended: Promise<number> }>((resolve, reject) => {
    const upgrade = request(url, { headers: {
      connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    }, signal: AbortSignal.timeout(3_000) });
    upgrade.on('error', reject);
    upgrade.on('response', (response) => { response.resume(); reject(new Error(`Upgrade rejected: ${response.statusCode}`)); });
    upgrade.on('upgrade', (_response, socket) => {
      const openedAt = performance.now();
      const ended = new Promise<number>((done) => socket.once('close', () => done(Math.round(performance.now() - openedAt))));
      socket.on('error', () => socket.destroy());
      socket.resume();
      resolve({ destroy: () => socket.destroy(), ended });
    });
    upgrade.end();
  });
}

async function idle(transport: Transport) {
  const fixture = start(transport);
  const clients = livePaths.map((path) => openFixtureSocket(fixture.origin, path));
  const silent: Awaited<ReturnType<typeof silentPeer>>[] = [];
  const startedAt = performance.now();
  try {
    await Promise.all(clients.map((client) => client.ready()));
    for (const path of livePaths) silent.push(await silentPeer(fixture.origin, path));
    await waitFor(() => fixture.tracker.activeCount() === 4, 'idle peers tracked');
    const silentClosedMs: Array<number | null> = [null, null];
    silent.forEach((peer, index) => { void peer.ended.then((duration) => { silentClosedMs[index] = duration; }); });
    await Bun.sleep(MAX_IDLE_MS);
    const pingResponsiveOpen = clients.map((client) => client.socket.readyState === WebSocket.OPEN);
    const stillActive = fixture.tracker.activeCount();
    console.log(JSON.stringify({
      probe: 'idle', transport, paths: livePaths, observationMs: Math.round(performance.now() - startedAt),
      silentClosedMs, pingResponsiveOpen, stillActive,
    }));
    silent.forEach((peer) => peer.destroy());
    clients.forEach((client) => client.terminate());
    await waitFor(() => fixture.tracker.activeCount() === 0, 'idle cleanup');
    assert(fixture.mock.opened.every(({ closes }) => closes === 1));
  } finally {
    silent.forEach((peer) => peer.destroy());
    await fixture.stop();
  }
}

if (process.argv.includes('--idle')) {
  await Promise.all(transportNames.map(idle));
} else if (process.argv.includes('--slow')) {
  const transport = process.argv.includes('--lugas') ? 'lugas' : 'elysia';
  await slowPeer(transport);
} else {
  for (const transport of transportNames) {
    for (const path of livePaths) await frameBounds(transport, path);
    await concurrency(transport);
  }
  await binaryBounds();
}
