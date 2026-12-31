import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const { chromium } = createRequire(process.env.PLAYWRIGHT_ENTRY)('playwright');
const origin = new URL(process.env.STANDBOARD_TEST_URL ?? 'http://127.0.0.1:4173');
assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname), 'Smoke tests mutate synthetic data; only loopback is allowed.');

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
  await p.getByLabel('Send standup room message').fill(message);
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

for (const [mode, startLabel, liveLabel] of [
  ['transcribe', 'Live Dictation', 'Stop Dictation'],
  ['interview', 'Start AI Voice Interview', 'End Voice Interview'],
]) {
  test(`live ${mode} waits for audio readiness before wiring capture`, async () => usePage(async p => {
    await p.addInitScript(() => {
      window.resumeAudio = {};
      window.captureStarted = false;
      window.AudioContext = class {
        state = 'suspended';
        currentTime = 0;
        destination = {};
        constructor({ sampleRate }) {
          this.sampleRate = sampleRate;
        }
        resume() {
          return new Promise(resolve => {
            window.resumeAudio[this.sampleRate] = () => {
              this.state = 'running';
              resolve();
            };
          });
        }
        createMediaStreamSource() {
          window.captureStarted = true;
          return { connect() {} };
        }
        createScriptProcessor() { return { connect() {} }; }
        async close() { this.state = 'closed'; }
      };
      navigator.mediaDevices.getUserMedia = async () => new MediaStream();
    });
    await p.routeWebSocket(`**/ws/live-${mode}*`, ws => ws.send(JSON.stringify({ type: 'ready' })));
    await start(p);
    await nav(p, /^Standup Live/, 'Standup Live');
    await button(p, startLabel).click();
    await p.waitForFunction(() => typeof window.resumeAudio[16000] === 'function');
    assert.equal(await p.evaluate(() => window.captureStarted), false);
    await p.evaluate(() => window.resumeAudio[16000]());
    if (mode === 'interview') {
      await p.waitForFunction(() => typeof window.resumeAudio[24000] === 'function');
      assert.equal(await p.evaluate(() => window.captureStarted), false);
      await p.evaluate(() => window.resumeAudio[24000]());
    }
    await button(p, liveLabel).waitFor();
    assert.equal(await p.evaluate(() => window.captureStarted), true);
  }));
}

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
