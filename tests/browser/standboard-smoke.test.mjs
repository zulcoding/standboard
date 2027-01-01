import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const { chromium } = createRequire(process.env.PLAYWRIGHT_ENTRY)('playwright');
const origin = new URL(process.env.STANDBOARD_TEST_URL ?? 'http://127.0.0.1:4173');
const expectedClient = process.env.STANDBOARD_EXPECT_CLIENT ?? 'eden';
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname), 'Smoke tests mutate synthetic data; only loopback is allowed.');
assert.ok(['eden', 'lugas'].includes(expectedClient), 'Expected client must be eden or lugas.');

async function usePage(run, viewport = { width: 1440, height: 1000 }) {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_EXECUTABLE });
  try {
    const context = await browser.newContext({ viewport, acceptDownloads: true, serviceWorkers: 'block' });
    await context.route('**/*', route =>
      new URL(route.request().url()).origin === origin.origin ? route.continue() : route.abort()
    );
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const uncaught = [];
    page.on('pageerror', error => uncaught.push(error.message));
    await run(page);
    assert.deepEqual(uncaught, [], 'Unexpected browser errors');
  } finally {
    await browser.close();
  }
}

const title = (p, name) => p.getByRole('heading', { level: 1, name, exact: true });
const button = (p, name) => p.getByRole('button', { name, exact: typeof name === 'string' });
const mainText = (p, label) => p.getByRole('main').getByText(label, { exact: true }).filter({ visible: true }).first();
async function nav(page, label, heading) {
  const menu = page.getByRole('navigation', { name: 'Primary workspace navigation' });
  await menu.getByRole('button', { name: label }).click();
  await title(page, heading).waitFor();
}
const start = async p => {
  await p.goto(origin.href);
  await title(p, 'Daily Standup').waitFor();
};

test('selected client keeps same-origin cookies without inventing authorization', async () => usePage(async p => {
  await p.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (new URL(url, location.href).pathname === '/api/workspace') {
        window.__standboardTestClient = init?.headers instanceof Headers ? 'lugas' : 'eden';
      }
      return originalFetch(input, init);
    };
  });
  await p.context().addCookies([{ name: 'standboard_synthetic', value: 'fixture', url: origin.origin }]);
  const request = p.waitForRequest(r => r.url().endsWith('/api/workspace') && r.method() === 'GET');
  await start(p);
  const headers = await (await request).allHeaders();
  assert.match(headers.cookie ?? '', /(?:^|;\s*)standboard_synthetic=fixture(?:;|$)/);
  assert.equal(headers.authorization, undefined);
  assert.equal(await p.evaluate(() => window.__standboardTestClient), expectedClient);
}));

test('check-in persists after reload and reports export nonempty CSV', async () => usePage(async p => {
  await start(p);
  const marker = 'Browser QA completed a check-in';
  await button(p, 'Log Check-in').click();
  await p.getByLabel('Completed Since Last Standup').fill(marker);
  const saved = p.waitForResponse(r => r.url().endsWith('/api/standups') && r.request().method() === 'POST');
  await button(p, 'Save Check-in').click();
  assert.ok((await saved).ok());
  await mainText(p, marker).waitFor();
  await p.reload();
  await mainText(p, marker).waitFor();
  await nav(p, /^Reports/, 'Reports & Velocity');
  const downloadPending = p.waitForEvent('download');
  await button(p, 'Export CSV').click();
  const download = await downloadPending;
  assert.match(download.suggestedFilename(), /\.csv$/i);
  const csv = await readFile(await download.path(), 'utf8');
  assert.ok(csv.trim().split(/\r?\n/).length > 1, 'CSV should contain a header and seeded rows');
}));

test('task creation, persisted status update, and deletion through the desktop UI', async () => usePage(async p => {
  await start(p);
  await nav(p, /^Tasks/, 'Tasks');
  const task = 'Browser QA task lifecycle';
  await button(p, 'New Task').first().click();
  await p.getByLabel('Task Title').fill(task);
  await p.getByLabel('Project', { exact: true }).fill('QA Browser');
  await p.getByLabel('Due Date').fill('2026-12-15');
  const created = p.waitForResponse(r => r.url().endsWith('/api/tasks') && r.request().method() === 'POST');
  await button(p, 'Create Task').click();
  assert.ok((await created).ok(), 'Expected task creation to succeed');
  await mainText(p, task).waitFor();
  const updated = p.waitForResponse(r => r.url().includes('/api/tasks/') && r.request().method() === 'PATCH');
  await p.getByLabel('Change status for ' + task, { exact: true }).filter({ visible: true }).selectOption('done');
  assert.ok((await updated).ok());
  await p.reload();
  await title(p, 'Daily Standup').waitFor();
  await nav(p, /^Tasks/, 'Tasks');
  assert.equal(await p.getByLabel('Change status for ' + task, { exact: true }).filter({ visible: true }).inputValue(), 'done');
  const deleted = p.waitForResponse(r => r.url().includes('/api/tasks/') && r.request().method() === 'DELETE');
  await p.getByRole('button', { name: 'Delete task ' + task, exact: true }).filter({ visible: true }).click();
  assert.ok((await deleted).ok());
  await mainText(p, task).waitFor({ state: 'hidden' });
}));

test('live message and draft are scoped to their session, published once, and removed from drafts', async () => usePage(async p => {
  await start(p);
  await nav(p, /^Standup Live/, 'Standup Live');
  const session = p.getByLabel('Live Session', { exact: true });
  const original = await session.inputValue();
  const name = 'Browser QA parallel session';
  const message = 'QA message only in the new session';
  const draft = 'QA draft to publish once';
  await button(p, 'New Session').click();
  await p.getByLabel('New live session title').fill(name);
  await button(p, 'Create Session').click();
  await p.getByLabel('New live session title').waitFor({ state: 'hidden' });
  assert.equal(await session.locator('option:checked').textContent(), name);
  const createdSession = await session.inputValue();
  assert.notEqual(original, createdSession);
  const composer = p.getByLabel('Send standup room message');
  const oversizedMessage = 'X'.repeat(1500) + '!';
  await composer.fill(oversizedMessage);
  await button(p, 'Send message').click();
  await p.getByRole('alert').filter({ hasText: /1,500 characters.*shorten or split/i }).waitFor();
  assert.equal(await composer.inputValue(), oversizedMessage);
  await composer.fill(message);
  await button(p, 'Send message').click();
  await mainText(p, message).waitFor();
  await button(p, 'Add Manual Draft').click();
  await p.getByPlaceholder('Add standup item...').fill(draft);
  await button(p, 'Add').click();
  await mainText(p, draft).waitFor();
  await session.selectOption(original);
  await mainText(p, message).waitFor({ state: 'hidden' });
  await mainText(p, draft).waitFor({ state: 'hidden' });
  await session.selectOption(createdSession);
  await mainText(p, message).waitFor();
  await mainText(p, draft).waitFor();
  await button(p, /^Publish Selected \(1\)$/).click();
  await p.getByText(/Published 1 standup item/).waitFor();
  await mainText(p, draft).waitFor({ state: 'hidden' });
  assert.ok(await button(p, /^Publish Selected \(0\)$/).isDisabled());
  await nav(p, /^Standup Daily/, 'Daily Standup');
  await mainText(p, draft).waitFor();
}));

test('reminders are log-only and the AI assistant handles an offline mock reply', async () => usePage(async p => {
  await start(p);
  await nav(p, /^Reminders & Team/, 'Daily Reminders & Team');
  await button(p, /^Log Reminder for/).click();
  await p.getByRole('status').filter({ hasText: /recorded in audit log/i }).waitFor();
  await nav(p, /^AI Assistant/, 'AI Assistant');
  let seen = 0;
  await p.route('**/api/ai/chat', async route => {
    seen++;
    await route.fulfill({ json: { reply: 'Synthetic assistant result', model: 'gemini-4-hydrogen', thinkingUsed: false } });
  });
  await p.getByLabel('Message StandBoard AI Assistant').fill('Summarize the test blocker');
  await p.getByLabel('Message StandBoard AI Assistant').press('Enter');
  await mainText(p, 'Synthetic assistant result').waitFor();
  assert.equal(seen, 1);
}));

test('mobile navigation works and recovery state can retry into the workspace', async () => usePage(async p => {
  const pattern = '**/api/workspace';
  await p.route(pattern, route => route.fulfill({
    status: 503, json: { error: 'Synthetic recovery fixture', recoveryMode: true }
  }));
  await p.goto(origin.href);
  await title(p, 'Workspace Recovery Mode').waitFor();
  await p.unroute(pattern);
  await button(p, 'Retry').click();
  await title(p, 'Daily Standup').waitFor();
  const menu = p.getByRole('navigation', { name: 'Mobile quick navigation' });
  await menu.getByRole('button', { name: /^Tasks$/ }).click();
  await title(p, 'Tasks').waitFor();
}, { width: 390, height: 844 }));

async function mockLiveVoice(p, endpoint) {
  await p.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
  });
  let socket;
  await p.routeWebSocket(`**/ws/${endpoint}*`, ws => {
    socket = ws;
    ws.send(JSON.stringify({ type: 'ready' }));
  });
  return (type, text) => socket.send(JSON.stringify({ type, text }));
}

for (const mode of ['interview', 'dictation']) {
  test(`${mode} keeps its oversized transcript visible and does not post it`, async () => usePage(async p => {
    const interview = mode === 'interview';
    const emit = await mockLiveVoice(p, interview ? 'live-interview' : 'live-transcribe');
    const question = 'What went well? ' + 'Q'.repeat(468);
    const marker = ` ${mode} tail marker`;
    // Interview: the 1,107-character answer fits alone; with the question and
    // speaker labels the formatted snapshot is 1,612 characters.
    const transcript = 'A'.repeat((interview ? 1107 : 1501) - marker.length) + marker;
    let posts = 0;
    await p.route('**/api/live/messages', route => {
      posts++;
      return route.continue();
    });
    await start(p);
    await nav(p, /^Standup Live/, 'Standup Live');
    await button(p, interview ? 'Start AI Voice Interview' : 'Live Dictation').click();
    await button(p, interview ? 'End Voice Interview' : 'Stop Dictation').waitFor();
    if (interview) {
      emit('outputTranscript', question);
      await mainText(p, question).waitFor();
    }
    emit(interview ? 'inputTranscript' : 'final', transcript);
    await mainText(p, transcript).waitFor();
    await button(p, interview ? 'Send Interview to Room Transcript' : 'Post to Room').click();
    await p.getByRole('alert').filter({ hasText: /1,500 characters/ }).waitFor();
    await mainText(p, transcript).waitFor();
    if (interview) await mainText(p, question).waitFor();
    assert.equal(posts, 0);
  }));
}

test('interview retries a failed post and consumes only the submitted text on success', async () => usePage(async p => {
  const emit = await mockLiveVoice(p, 'live-interview');
  const question = 'Synthetic interview question?';
  const answer = 'Synthetic interview answer';
  const extension = 'with a late extension';
  const followUp = 'Synthetic follow-up question?';
  const snapshot = `StandBoard AI: ${question}\nYou: ${answer}`;
  const tail = `You: ${extension}\nStandBoard AI: ${followUp}`;
  const posts = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await p.route('**/api/live/messages', async route => {
    posts.push(route.request().postDataJSON().text);
    if (posts.length === 1) {
      await route.fulfill({ status: 503, json: { error: 'Synthetic post failure' } });
      return;
    }
    if (posts.length === 2) await pending;
    await route.continue();
  });
  await start(p);
  await nav(p, /^Standup Live/, 'Standup Live');
  await button(p, 'Start AI Voice Interview').click();
  await button(p, 'End Voice Interview').waitFor();
  emit('outputTranscript', question);
  emit('inputTranscript', answer);
  const post = button(p, 'Send Interview to Room Transcript');
  try {
    await post.click();
    const error = p.getByRole('alert').filter({ hasText: /could not post (?:the )?interview/i });
    await error.waitFor();
    await mainText(p, question).waitFor();
    await mainText(p, answer).waitFor();
    const requested = p.waitForRequest('**/api/live/messages');
    await post.evaluate(el => { el.click(); el.click(); });
    await requested;
    assert.ok(await button(p, 'Posting...').isDisabled());
    await error.waitFor({ state: 'hidden' });
    emit('inputTranscript', ` ${extension}`);
    emit('outputTranscript', followUp);
    await mainText(p, `${answer} ${extension}`).waitFor();
    await mainText(p, followUp).waitFor();
    release();
    await mainText(p, snapshot).waitFor();
    await mainText(p, extension).waitFor();
    await mainText(p, followUp).waitFor();
    assert.equal(await mainText(p, question).count(), 0);
    assert.equal(await mainText(p, `${answer} ${extension}`).count(), 0);
    const saved = p.waitForResponse('**/api/live/messages');
    await post.click();
    await post.waitFor({ state: 'hidden' });
    assert.deepEqual(posts, [snapshot, snapshot, tail]);
    const { workspace } = await (await saved).json();
    const texts = workspace.liveMessages.map(message => message.text);
    assert.deepEqual(texts.filter(text => text === snapshot || text === tail), [snapshot, tail]);
  } finally {
    release();
  }
}));

test('dictation retains late finals across a delayed room post and stop drain', async () => usePage(async p => {
  await p.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
  });
  const first = 'Synthetic first final';
  const tail = 'second final third final';
  let socket;
  let ends = 0;
  await p.routeWebSocket('**/ws/live-transcribe*', ws => {
    socket = ws;
    ws.onMessage(message => {
      if (!JSON.parse(message).audioStreamEnd) return;
      ends++;
      ws.send(JSON.stringify({ type: 'final', text: 'second final' }));
    });
    ws.send(JSON.stringify({ type: 'ready' }));
    ws.send(JSON.stringify({ type: 'final', text: first }));
  });
  const posts = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await p.route('**/api/live/messages', async route => {
    posts.push(route.request().postDataJSON().text);
    await pending;
    await route.continue();
  });
  await start(p);
  await nav(p, /^Standup Live/, 'Standup Live');
  await p.clock.install();
  await p.clock.pauseAt(new Date(Date.now() + 1000));
  await button(p, 'Live Dictation').click();
  const post = button(p, /^(Post to Room|Posting\.\.\.)$/);
  try {
    const requested = p.waitForRequest('**/api/live/messages');
    await post.click();
    await requested;
    const lockedWhileSaving = await post.isDisabled();
    await button(p, 'Stop Dictation').click();
    await mainText(p, `${first} second final`).waitFor();
    await p.clock.fastForward(850);
    socket.send(JSON.stringify({ type: 'final', text: 'third final' }));
    await mainText(p, `${first} ${tail}`).waitFor();
    release();
    await mainText(p, first).waitFor();
    assert.equal(await mainText(p, tail).count(), 1, 'Only the submitted snapshot should be cleared');
    assert.ok(lockedWhileSaving, 'Cannot submit the same snapshot twice');
    assert.ok(await post.isDisabled(), 'Cannot post before the socket finishes draining');
    assert.equal(ends, 1);
    await socket.close();
    const saved = p.waitForResponse('**/api/live/messages');
    await post.click();
    await post.waitFor({ state: 'hidden' });
    assert.deepEqual(posts, [first, tail]);
    const { workspace } = await (await saved).json();
    const texts = workspace.liveMessages.map(message => message.text);
    assert.deepEqual(texts.filter(text => posts.includes(text)), [first, tail]);
  } finally {
    release();
  }
}));

test('switching sessions drops a delayed voice-note result instead of publishing it', async () => usePage(async p => {
  await start(p);
  await nav(p, /^Standup Live/, 'Standup Live');
  let permit;
  const gate = new Promise(resolve => { permit = resolve; });
  let markRequested;
  const requested = new Promise(resolve => { markRequested = resolve; });
  const transcript = 'Synthetic delayed voice note from the old session';
  await p.route('**/api/ai/transcribe', async route => {
    markRequested();
    await gate;
    await route.fulfill({ json: { transcript, model: 'synthetic' } });
  });
  try {
    await p.locator('input[type=file]').setInputFiles({
      name: 'sample.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('synthetic fixture')
    });
    await requested;
    await button(p, 'New Session').click();
    await p.getByLabel('New live session title').fill('QA voice isolation');
    await button(p, 'Create Session').click();
    await p.getByLabel('New live session title').waitFor({ state: 'hidden' });
    const response = p.waitForResponse(r => r.url().endsWith('/api/ai/transcribe'));
    const posted = p.waitForRequest(r => r.url().endsWith('/api/live/messages') &&
      r.method() === 'POST', { timeout: 650 }).then(() => true, () => false);
    permit();
    assert.ok((await response).ok());
    assert.equal(await posted, false, 'The old session result must be discarded after switching');
    assert.equal(await p.getByText(transcript, { exact: false }).count(), 0);
  } finally {
    permit();
  }
}));

async function mockLiveAudio(page, mode) {
  await page.addInitScript(() => {
    window.liveAudio = { contexts: [], tracks: [], captureStarted: false };
    window.AudioContext = class extends EventTarget {
      state = 'suspended';
      currentTime = 0;
      destination = {};
      finishResume = null;
      constructor({ sampleRate }) {
        super();
        this.sampleRate = sampleRate;
        this.addEventListener('statechange', event => this.onstatechange?.(event));
        window.liveAudio.contexts.push(this);
      }
      changeState(state) {
        this.state = state;
        this.dispatchEvent(new Event('statechange'));
      }
      resume() {
        return new Promise(resolve => {
          this.finishResume = () => {
            this.finishResume = null;
            if (this.state !== 'closed') this.changeState('running');
            resolve();
          };
        });
      }
      createMediaStreamSource() {
        window.liveAudio.captureStarted = true;
        return { connect() {} };
      }
      createScriptProcessor() { return { connect() {} }; }
      async close() { this.changeState('closed'); }
    };
    navigator.mediaDevices.getUserMedia = async () => {
      const track = { stopped: false, stop() { this.stopped = true; } };
      window.liveAudio.tracks.push(track);
      return { getTracks: () => [track] };
    };
  });

  const connections = new EventEmitter();
  await page.routeWebSocket(`**/ws/live-${mode}*`, ws => {
    const events = new EventEmitter();
    ws.onClose(() => events.emit('close'));
    ws.onMessage(message => {
      if (JSON.parse(message).audioStreamEnd) events.emit('drain');
    });
    connections.emit('connect', {
      send: (type, payload) => ws.send(JSON.stringify({ type, ...payload })),
      waitFor: event => once(events, event, { signal: AbortSignal.timeout(8000) }),
    });
  });

  return () => once(connections, 'connect', { signal: AbortSignal.timeout(8000) }).then(([socket]) => socket);
}

const waitForResume = (page, sampleRate) => page.waitForFunction(
  rate => typeof window.liveAudio.contexts.findLast(context => context.sampleRate === rate)?.finishResume === 'function',
  sampleRate
);
const finishResume = (page, sampleRate) => page.evaluate(
  rate => window.liveAudio.contexts.findLast(context => context.sampleRate === rate).finishResume(),
  sampleRate
);
const interruptInput = page => page.evaluate(() =>
  window.liveAudio.contexts.findLast(context => context.sampleRate === 16000).changeState('interrupted')
);
const audioResources = page => page.evaluate(() => ({
  contexts: window.liveAudio.contexts.map(context => context.state),
  tracks: window.liveAudio.tracks.map(track => track.stopped),
}));

for (const [mode, startLabel, liveLabel] of [
  ['transcribe', 'Live Dictation', 'Stop Dictation'],
  ['interview', 'Start AI Voice Interview', 'End Voice Interview'],
]) {
  const sampleRates = mode === 'interview' ? [16000, 24000] : [16000];
  const closedContexts = sampleRates.map(() => 'closed');

  async function connect(page, nextSocket, checkStartup = false) {
    const connecting = nextSocket();
    await button(page, startLabel).click();
    for (const rate of sampleRates) {
      await waitForResume(page, rate);
      if (checkStartup) assert.equal(await page.evaluate(() => window.liveAudio.captureStarted), false);
      await finishResume(page, rate);
    }
    return connecting;
  }

  test(`live ${mode} waits for audio readiness at startup and socket ready`, async () => usePage(async p => {
    const nextSocket = await mockLiveAudio(p, mode);
    await start(p);
    await nav(p, /^Standup Live/, 'Standup Live');
    const socket = await connect(p, nextSocket, true);
    assert.equal(await p.evaluate(() => window.liveAudio.captureStarted), true);

    await interruptInput(p);
    socket.send('ready');
    await waitForResume(p, 16000);
    assert.equal(await button(p, liveLabel).count(), 0, 'Socket ready must not activate interrupted input');
    await finishResume(p, 16000);
    await button(p, liveLabel).waitFor();
  }));

  test(`live ${mode} cleans up stalled and interrupted input and can retry`, async () => usePage(async p => {
    const nextSocket = await mockLiveAudio(p, mode);
    await p.clock.install();
    await start(p);
    await nav(p, /^Standup Live/, 'Standup Live');
    const alerts = p.getByRole('main').getByRole('alert');
    const timeoutError = mainText(p, 'Audio startup timed out. Try starting the session again.');
    const inputError = mainText(p, 'Microphone audio stopped. Try starting the session again.');

    const stalledSocket = await connect(p, nextSocket);
    await interruptInput(p);
    stalledSocket.send('ready');
    await waitForResume(p, 16000);
    assert.equal(await button(p, liveLabel).count(), 0);
    const stalledClosed = stalledSocket.waitFor('close');
    await p.clock.fastForward(3001);
    await timeoutError.waitFor();
    await stalledClosed;
    assert.deepEqual(await audioResources(p), { contexts: closedContexts, tracks: [true] });

    const retrySocket = await connect(p, nextSocket);
    retrySocket.send('ready');
    await button(p, liveLabel).waitFor();
    const retryClosed = retrySocket.waitFor('close');
    await interruptInput(p);
    await inputError.waitFor();
    await retryClosed;
    assert.equal(await button(p, liveLabel).count(), 0);
    assert.deepEqual(await audioResources(p), { contexts: [...closedContexts, ...closedContexts], tracks: [true, true] });

    const normalSocket = await connect(p, nextSocket);
    normalSocket.send('ready');
    await button(p, liveLabel).waitFor();
    const normalClosed = normalSocket.waitFor('close');
    const draining = mode === 'transcribe' ? normalSocket.waitFor('drain') : null;
    await button(p, liveLabel).click();
    if (draining) {
      await draining;
      normalSocket.send('ready');
      normalSocket.send('final', { text: 'Synthetic drain final' });
      await mainText(p, 'Synthetic drain final').waitFor();
      await button(p, 'Finishing dictation...').waitFor();
      assert.equal(await alerts.count(), 0);
      normalSocket.send('closed');
    }
    await normalClosed;
    await button(p, startLabel).waitFor();
    assert.equal(await alerts.count(), 0, 'Intentional stop must not raise an error');
  }));
}
