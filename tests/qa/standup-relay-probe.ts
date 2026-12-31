import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSeedWorkspace } from '../../src/data/seedWorkspace';
import { createStandBoardApp } from '../../src/server/app';
import { startLugasSpike } from '../../src/server/lugasSpike';
import { prepareStandupCreate } from '../../src/server/standupMemberOperations';
import { STANDUPS_PATH } from '../../src/server/standupMemberSchemas';
import { createFileWorkspaceStore } from '../../src/server/store';
import type { StandupEntry, WorkspaceState } from '../../src/types/standup';

const mib = 1024 * 1024;
const workspaceFile = 'workspace.json';
const input = {
  memberId: 'm-elena', divisionId: 'engineering', date: '2028-02-29', plans: ['Plan'], completed: [], blockers: [],
} as const;

if (process.send) {
  const store = createFileWorkspaceStore(workspaceFile);
  store.save({ ...createSeedWorkspace(), entries: [] });
  const relay = process.env.STANDBOARD_LUGAS_SPIKE === '1' ? startLugasSpike(store) : undefined;
  const app = createStandBoardApp({ store, ...relay });
  app.listen({ hostname: '127.0.0.1', port: 0 });
  process.send(app.server!.port);
} else {
  assert.equal(process.platform, 'linux', 'Linux /proc is required for server RSS measurements');
  for (const size of [16, 32]) {
    const body = JSON.stringify({ ...input, ignored: 'x'.repeat(size * mib - 128) });
    await compare(`ignored JSON ${size} MiB`, 'application/json', body, 'Plan', 1);
  }
  for (const [size, count] of [[4, 10400], [16, 41600]]) {
    const line = 'x'.repeat(400);
    const body = JSON.stringify({ ...input, plans: Array<string>(count).fill(line) });
    await compare(`recognized JSON ${size} MiB`, 'application/json', body, line, count);
  }
  const line = `x${'\u0001'.repeat(398)}y`;
  const count = 4096;
  const fields = [
    ['memberId', input.memberId], ['divisionId', input.divisionId], ['date', input.date],
    ['completed', ''], ['completed', ''], ['blockers', ''], ['blockers', ''],
    ...Array.from({ length: count }, () => ['plans', line]),
  ];
  const boundary = 'standboard-relay-probe';
  const multipart = fields.map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
  ).join('') + `--${boundary}--\r\n`;
  await compare('multipart expansion', `multipart/form-data; boundary=${boundary}`, multipart, line, count);
  await compare('URL-encoded expansion', 'application/x-www-form-urlencoded', new URLSearchParams(fields).toString(), line, count);
}

async function compare(label: string, contentType: string, body: string, line: string, count: number) {
  const inboundBytes = Buffer.byteLength(body);
  const preparedBytes = Buffer.byteLength(JSON.stringify(prepareStandupCreate({
    ...input, plans: Array<string>(count).fill(line), completed: [], blockers: [],
  })));
  assert.ok(inboundBytes <= 32 * mib && preparedBytes <= 16 * mib, 'Probe byte limits exceeded');
  const off = await measure(false, contentType, body, line, count);
  const on = await measure(true, contentType, body, line, count);
  assert.equal(on.digest, off.digest, `${label}: normalized response and workspace differ`);
  assert.equal(on.status, off.status);
  assert.equal(on.storeBytes, off.storeBytes);
  for (const [mode, { digest, ...result }] of [['off', off], ['on', on]] as const) {
    console.log(JSON.stringify({ label, mode, inboundBytes, preparedBytes, ...result }));
  }
}

function serverMemory(pid: number) {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const kib = (name: string) => {
    const match = status.match(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm'));
    assert.ok(match, `${name} missing for server ${pid}`);
    return Number(match[1]);
  };
  return { rssKiB: kib('VmRSS'), peakKiB: kib('VmHWM') };
}

async function measure(optIn: boolean, contentType: string, body: string, line: string, count: number) {
  const directory = mkdtempSync(join(tmpdir(), 'standboard-relay-probe-'));
  try {
    const ready = Promise.withResolvers<number>();
    const signal = AbortSignal.timeout(30_000);
    const child = Bun.spawn([process.execPath, '--no-env-file', import.meta.path], {
      cwd: directory,
      env: { NODE_ENV: 'production', TZ: 'UTC', ...(optIn ? { STANDBOARD_LUGAS_SPIKE: '1' } : {}) },
      signal,
      ipc: (port: number) => ready.resolve(port),
    });
    let status: number;
    let bytes: ArrayBuffer;
    let wallMs: number;
    let baseline: ReturnType<typeof serverMemory>;
    let after: ReturnType<typeof serverMemory>;
    try {
      const port = await Promise.race([
        ready.promise,
        child.exited.then((code) => { throw new Error(`Probe server exited before readiness (${code})`); }),
      ]);
      baseline = serverMemory(child.pid);
      const start = performance.now();
      const response = await fetch(`http://127.0.0.1:${port}${STANDUPS_PATH}`, {
        method: 'POST', headers: { 'content-type': contentType }, body, signal, redirect: 'error', proxy: false,
      });
      bytes = await response.arrayBuffer();
      wallMs = Math.round(performance.now() - start);
      after = serverMemory(child.pid);
      status = response.status;
      assert.equal(status, 200, new TextDecoder().decode(bytes.slice(0, 1024)));
      assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    } finally {
      child.kill('SIGKILL');
      await child.exited;
    }

    const path = join(directory, workspaceFile);
    const storeBytes = statSync(path).size;
    const payload = JSON.parse(new TextDecoder().decode(bytes)) as { entry: StandupEntry; workspace: WorkspaceState };
    const { entry, workspace } = payload;
    assert.equal(workspace.entries.length, 1);
    assert.deepEqual(workspace.entries[0], entry);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), workspace);
    assert.equal(entry.plans.length, count);
    assert.ok(entry.plans.every((item) => item.text === line));
    assert.match(entry.id, /^e-[0-9a-f]{8}$/);
    assert.match(entry.updatedAt, /^\d{2}:\d{2} Local$/);
    entry.id = '<generated>';
    entry.updatedAt = '<generated>';
    for (const [index, item] of entry.plans.entries()) {
      assert.match(item.id, /^pl-\d{13}-\d+$/);
      assert.ok(item.id.endsWith(`-${index}`));
      item.id = `pl-${index}`;
    }
    workspace.entries[0] = entry;
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    return {
      status, wallMs, rssStartKiB: baseline.rssKiB, rssEndKiB: after.rssKiB,
      peakKiB: after.peakKiB, peakOverStartKiB: after.peakKiB - baseline.rssKiB,
      responseBytes: bytes.byteLength, storeBytes, digest,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
