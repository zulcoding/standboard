import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { createStandBoardApp, getLiveSessionTracker } from '../../src/server/app';
import { createGeminiService } from '../../src/server/geminiService';
import { createMemoryWorkspaceStore } from '../../src/server/store';
import { CHUNK_BYTES, CHUNK_MS, validateSpeechFixture } from './synthetic-speech.mjs';
import { scoreSyntheticTranscript } from './synthetic-transcript-match.mjs';
import { COMPARISON, createCopilotJudge, judgeConfig, NOT_EVALUATED, verifyJudgeInstalled } from './copilot-transcript-judge.mjs';

import { prepareSyntheticReport } from './public-synthetic-report.mjs';

const live = process.argv.includes('--live');
const syntheticReport = live ? prepareSyntheticReport(process.env) : null;
if (syntheticReport) {
  for (const path of Object.values(syntheticReport.fixturePaths)) {
    if (!(await lstat(path)).isFile()) throw new Error('Fixed synthetic QA fixture is not a regular file.');
  }
}
const config = live ? judgeConfig(process.env) : null;
if (live && (!config || !verifyJudgeInstalled(config))) {
  throw new Error('NOT_EVALUATED: Copilot Free attestation, scoped token and pinned SDK are required before live QA.');
}
const liveJudge = createCopilotJudge(config);
if (live && !process.env.GEMINI_API_KEY?.trim()) {
  throw new Error('GEMINI_API_KEY is missing from environment gemini-live-qa.');
}
type Locale = 'en' | 'id';
type Scenario = 'interview' | 'transcribe-en' | 'transcribe-id' | 'reconnect';
const utterances: Record<Locale, Buffer> = {
  en: live ? await readFile(syntheticReport?.fixturePaths.en ?? process.env.GEMINI_QA_PCM ?? '') : Buffer.alloc(CHUNK_BYTES),
  id: live ? await readFile(syntheticReport?.fixturePaths.id ?? process.env.GEMINI_QA_PCM_ID ?? '') : Buffer.alloc(CHUNK_BYTES),
};
if (live) {
  for (const locale of ['en', 'id'] as const) {
    try { validateSpeechFixture(utterances[locale]); }
    catch { throw new Error('Invalid synthetic PCM for transcription locale ' + locale + '.'); }
  }
}
const protocolCounts = {
  sdk_audio: 0, sdk_eof: 0, sdk_interim: 0, sdk_final: 0, sdk_other: 0,
};
const service = createGeminiService({
  observeTranscription(event) { protocolCounts[event] = Math.min(999, protocolCounts[event] + 1); },
});
const token = randomUUID();
let mockInterrupted = false;
let mockSuppressFinal = false;
let mockLocale: Locale = 'en';
let mockExtraFinal = false;
let mockTailDelayMs = 0;
const mockJudgeSamples: string[] = [];
const MIN_POST_EOF_MS = 1500;
const FINAL_QUIET_MS = 600;
const LIVE_STAGE_DEADLINE_MS = 38_000;
let mockCloseCount = 0;
const app = createStandBoardApp({
  store: createMemoryWorkspaceStore(),
  verifyWsAuth: async ({ token: incoming }) =>
    incoming === token
      ? { authorized: true }
      : { authorized: false, status: 401, error: 'QA socket not authorized.' },
  gemini: live ? service : {
    ...service,
    connectLiveInterview: async ({ callbacks }) => ({
      sendRealtimeInput() {
        callbacks.onAudio('AQIDBA==');
        if (mockInterrupted) callbacks.onInterrupted();
        callbacks.onTurnComplete();
      },
      close() { mockCloseCount++; },
    }),
    connectLiveTranscribe: async ({ callbacks }) => {
      let audioSeen = false;
      const mockText = mockLocale === 'id' ? ['Ini adalah tes', 'rapat harian.'] : ['This is a', 'stand-up tezt.'];
      return {
        sendRealtimeInput({ audio, audioStreamEnd }) {
          if (audio) {
            audioSeen = true;
            // A plausible interim result must not pass the QA smoke test.
            callbacks.onInterim(mockText.join(' '));
          }
          if (audioStreamEnd && audioSeen && !mockSuppressFinal) {
            audioSeen = false;
            callbacks.onFinal(mockText[0]);
            if (mockTailDelayMs) setTimeout(() => callbacks.onFinal(mockText[1]), mockTailDelayMs);
            else callbacks.onFinal(mockText[1]);
            if (mockExtraFinal) {
              setTimeout(() => callbacks.onFinal('This extra sentence was not spoken.'), 100);
            }
          }
        },
        close() { mockCloseCount++; },
      };
    },
  },
});
app.listen({ port: 0, hostname: '127.0.0.1' });
const server = app.server;
if (!server) throw new Error('QA loopback server did not start.');
const port = server.port;
const sockets = new Set<WebSocket>();

async function session(kind: Scenario) {
  const locale = kind === 'transcribe-en' ? 'en' : kind === 'transcribe-id' ? 'id' : null;
  const path = locale ? 'live-transcribe' : 'live-interview';
  if (locale) {
    mockLocale = locale;
    for (const key of Object.keys(protocolCounts) as (keyof typeof protocolCounts)[]) protocolCounts[key] = 0;
  }
  const params = new URLSearchParams({
    token, memberName: 'QA Member', divisionName: 'QA Team', voice: 'Zephyr', language: 'en',
  });
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws/' + path + '?' + params);
  sockets.add(ws);
  let ready = false, audio = false, turnDone = false;
  let finalText = '', overflow = false, compareStarted = false;
  let eofAt: number | null = null, firstFinalAt: number | null = null, lastFinalAt: number | null = null;
  let judgeAt: number | null = null, finalsBeforeEof = 0;
  const judgeAbort = new AbortController();
  const compare = live ? liveJudge : createCopilotJudge({}, async (_config, { locale, sample }) => {
    mockJudgeSamples.push(sample);
    return JSON.stringify({
      verdict: scoreSyntheticTranscript(sample, locale).accepted ? COMPARISON.MATCH : COMPARISON.MISMATCH,
      score: 100, reason: 'Synthetic verifier fixture.',
    });
  });
  let judgment: { verdict: string; score: number | null; reason: string | null } = NOT_EVALUATED;
  let audioChunks = 0, inputEnded = false, interimEvents = 0, finalEvents = 0;
  const closeCountBefore = mockCloseCount;
  try {
    await new Promise<void>((pass, fail) => {
      let finalQuietTimer: ReturnType<typeof setTimeout> | undefined;
      const alarm = setTimeout(() => {
        clearTimeout(finalQuietTimer);
        judgeAbort.abort();
        const detail = locale
          ? ` (ready=${ready}, chunks=${audioChunks}, eof=${inputEnded}, interim=${interimEvents}, final=${finalEvents}, finalLength=${finalText.length})` +
            (live ? ` (sdkAudio=${protocolCounts.sdk_audio}, sdkEof=${protocolCounts.sdk_eof}, sdkInterim=${protocolCounts.sdk_interim}, sdkFinal=${protocolCounts.sdk_final}, sdkOther=${protocolCounts.sdk_other})` : '')
          : '';
        fail(new Error(kind + (locale ? ': NOT_EVALUATED' : '') + ' exceeded the smoke-test deadline' + detail + '.'));
      }, live ? LIVE_STAGE_DEADLINE_MS : 4_000);
      const releaseTimers = () => {
        clearTimeout(alarm);
        clearTimeout(finalQuietTimer);
        judgeAbort.abort();
      };
      const done = () => { releaseTimers(); pass(); };
      const finishTranscription = () => {
        clearTimeout(finalQuietTimer);
        if (!locale || eofAt === null || lastFinalAt === null || compareStarted) return;
        // Both bounds must hold. Neither is an upstream completion acknowledgment.
        // A final arriving during the only judge request still invalidates it.
        const readyAt = Math.max(eofAt + MIN_POST_EOF_MS, lastFinalAt + FINAL_QUIET_MS);
        finalQuietTimer = setTimeout(() => {
          if (overflow || !finalText.trim()) { stop('NOT_EVALUATED: no bounded final text.'); return; }
          compareStarted = true;
          judgeAt = performance.now();
          void compare({ locale, sample: finalText, signal: judgeAbort.signal }).then(result => {
            if (judgeAbort.signal.aborted) return;
            judgment = result;
            if (result.verdict === COMPARISON.MATCH) done();
            else stop(result.verdict === COMPARISON.MISMATCH ? 'MISMATCH' : 'NOT_EVALUATED: Copilot unavailable or invalid verdict.');
          }).catch(() => stop('NOT_EVALUATED: verifier unavailable.'));
        }, Math.max(0, Math.ceil(readyAt - performance.now())));
      };
      const stop = (message: string) => { releaseTimers(); fail(new Error(kind + ': ' + message)); };
      ws.addEventListener('error', () => stop('loopback WebSocket transport error.'));
      ws.addEventListener('close', () => stop('closed before required events.'));
      ws.addEventListener('message', e => {
        let m;
        try { m = JSON.parse(String(e.data)); } catch { stop('invalid event JSON.'); return; }
        if (m.type === 'error') {
          // Never echo the provider error body or credentials into the public run log.
          const providerStatus = String(m.error ?? '').match(/\b(400|401|403|404|429|500|503|1008|1011)\b/)?.[1];
          stop('provider reported an error' + (providerStatus ? ' (' + providerStatus + ')' : '') + '.');
          return;
        }
        if (m.type === 'closed') { stop('provider closed the session.'); return; }
        if (kind === 'interview' && m.type === 'interrupted') {
          stop('provider interrupted the response.');
          return;
        }
        if (m.type === 'ready' && !ready) {
          ready = true;
          if (kind === 'reconnect') { done(); return; }
          if (kind === 'interview') {
            ws.send(JSON.stringify({ text: 'Say one short greeting only in English.' }));
          } else if (locale) {
            const utterance = utterances[locale];
            void (async () => {
              for (let offset = 0; offset < utterance.length; offset += CHUNK_BYTES) {
                if (ws.readyState !== WebSocket.OPEN) return;
                ws.send(JSON.stringify({ audio: utterance.subarray(offset, offset + CHUNK_BYTES).toString('base64') }));
                audioChunks++;
                // Let each packet's real-time duration elapse before the next one or EOF.
                if (live) await sleep(CHUNK_MS);
              }
              if (ws.readyState !== WebSocket.OPEN) return;
              ws.send(JSON.stringify({ audioStreamEnd: true }));
              inputEnded = true;
              eofAt = performance.now();
              finishTranscription();
            })().catch(() => stop('could not send QA audio.'));
          }
        } else if (ready && m.type === 'audio' && typeof m.audio === 'string' && Buffer.from(m.audio, 'base64').length) {
          audio = true;
        } else if (ready && m.type === 'turnComplete') {
          turnDone = true;
        } else if (ready && locale && m.type === 'interim') {
          interimEvents++;
        } else if (ready && locale && m.type === 'final' && typeof m.text === 'string') {
          finalEvents++;
          const finalAt = performance.now();
          firstFinalAt ??= finalAt;
          lastFinalAt = finalAt;
          if (eofAt === null) finalsBeforeEof++;
          const segment = m.text.trim();
          if (segment && !overflow) {
            const updated = finalText ? finalText + ' ' + segment : segment;
            if (updated.length > 600) { overflow = true; finalText = ''; }
            else finalText = updated;
          }
          if (compareStarted) { stop('NOT_EVALUATED: final text changed during comparison.'); return; }
          finishTranscription();
        }
        if (kind === 'interview' && audio && turnDone) done();
      });
    });
  } finally {
    if (locale && live) {
      const elapsed = (start: number | null, end: number | null) =>
        start === null || end === null ? 'n/a' :
          Math.max(-LIVE_STAGE_DEADLINE_MS, Math.min(LIVE_STAGE_DEADLINE_MS, Math.round(end - start)));
      console.log('QA timing ' + locale + ' (finals=' + Math.min(999, finalEvents) +
        ', preEofFinals=' + Math.min(999, finalsBeforeEof) + ', eofToFirstFinalMs=' + elapsed(eofAt, firstFinalAt) +
        ', eofToLastFinalMs=' + elapsed(eofAt, lastFinalAt) + ', eofToJudgeMs=' + elapsed(eofAt, judgeAt) +
        ', lastFinalToJudgeMs=' + elapsed(lastFinalAt, judgeAt) + ')');
    }
    if (locale && syntheticReport) {
      syntheticReport.record(locale, { finalTranscript: finalText.trim() || null, ...judgment });
    }
    ws.close();
    const tracker = getLiveSessionTracker(app);
    for (let i = 0; i < 40 && tracker?.activeCount(); i++) await sleep(25);
    if (tracker?.activeCount() !== 0) throw new Error(kind + ': local session cleanup not observed.');
    if (!live && mockCloseCount !== closeCountBefore + 1) {
      throw new Error(kind + ': expected exactly one close of the mock provider session.');
    }
  }
  console.log('PASS ' + kind + ' (' + (live ? 'live provider' : 'mock provider') + ')');
}

try {
  const scenarios = ['interview', 'transcribe-en', 'transcribe-id', 'reconnect'] as const;
  for (const kind of scenarios) {
    try { await session(kind); }
    catch (error) {
      if (!live) throw error;
      console.error(error instanceof Error ? error.message : kind + ': unknown smoke-test failure.');
      process.exitCode = 1;
    }
  }
  if (!live) {
    mockTailDelayMs = 850;
    const before = mockJudgeSamples.length;
    await session('transcribe-en');
    if (mockJudgeSamples.length !== before + 1 || mockJudgeSamples[before] !== 'This is a stand-up tezt.') {
      throw new Error('The delayed final was not included in the sole judge request.');
    }
    console.log('PASS 850 ms final tail included before sole comparison (mock provider)');
    mockTailDelayMs = 0;
    mockSuppressFinal = true;
    let rejectedWithoutFinal = false;
    try {
      await session('transcribe-en');
    } catch (error) {
      if (!(error instanceof Error) || !/eof=true, interim=1, final=0/.test(error.message)) throw error;
      rejectedWithoutFinal = true;
    }
    if (!rejectedWithoutFinal) throw new Error('Interim-only transcription incorrectly passed.');
    console.log('PASS interim-only transcription rejected (mock provider)');
    mockSuppressFinal = false;
    mockExtraFinal = true;
    let rejectedExtraFinal = false;
    try {
      await session('transcribe-id');
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'transcribe-id: MISMATCH') throw error;
      rejectedExtraFinal = true;
    }
    if (!rejectedExtraFinal) throw new Error('Matching prefix followed by an extra final incorrectly passed.');
    console.log('PASS matching prefix with extra final rejected (mock provider)');
    mockInterrupted = true;
    let rejectedAsInterrupted = false;
    try {
      await session('interview');
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('provider interrupted the response')) throw error;
      rejectedAsInterrupted = true;
    }
    if (!rejectedAsInterrupted) throw new Error('An interrupted interview incorrectly passed.');
    console.log('PASS interrupted turn rejected (mock provider)');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Unknown smoke-test failure.');
  process.exitCode = 1;
} finally {
  for (const ws of sockets) ws.close();
  getLiveSessionTracker(app)?.closeAll();
  server.stop(true);
  if (syntheticReport) {
    try { await syntheticReport.write(); }
    catch { console.error('Public synthetic QA report could not be written.'); process.exitCode = 1; }
  }
}
