import { expect, mock, test } from 'bun:test';
import { Pcm24kPlayer } from './audioPcm';
import { requestLiveMicrophone, resumeAudioContext } from './liveAudio';

const stream = {} as MediaStream;

test('requests echo cancellation, noise suppression, and automatic gain as preferences', async () => {
  const getUserMedia = mock<MediaDevices['getUserMedia']>(async () => stream);

  expect(await requestLiveMicrophone({ getUserMedia })).toBe(stream);
  expect(getUserMedia.mock.calls).toEqual([[
    {
      audio: {
        echoCancellation: { ideal: true },
        noiseSuppression: { ideal: true },
        autoGainControl: { ideal: true },
      },
    },
  ]]);
});

for (const name of ['OverconstrainedError', 'NotSupportedError']) {
  test(`retries with plain audio after ${name}`, async () => {
    const getUserMedia = mock(async () => stream)
      .mockRejectedValueOnce(new DOMException('Constraints unavailable', name));

    expect(await requestLiveMicrophone({ getUserMedia })).toBe(stream);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: true });
  });
}

test('surfaces microphone permission denial without retrying', async () => {
  const error = new DOMException('Permission denied', 'NotAllowedError');
  const getUserMedia = mock(async () => { throw error; });

  await expect(requestLiveMicrophone({ getUserMedia })).rejects.toBe(error);
  expect(getUserMedia).toHaveBeenCalledTimes(1);
});

test('does not retry a microphone request after the session is canceled', async () => {
  const error = new DOMException('Constraints unavailable', 'OverconstrainedError');
  const getUserMedia = mock(async () => { throw error; });

  await expect(requestLiveMicrophone({ getUserMedia }, () => false)).rejects.toBe(error);
  expect(getUserMedia).toHaveBeenCalledTimes(1);
});

test('bounds a hanging resume and surfaces a rejected resume', async () => {
  const suspended = { state: 'suspended' as const, resume: () => new Promise<void>(() => {}) };
  await expect(resumeAudioContext(suspended, 10)).rejects.toThrow('Audio startup timed out');

  const error = new DOMException('Cannot resume audio', 'InvalidStateError');
  await expect(resumeAudioContext({ ...suspended, resume: async () => { throw error; } }))
    .rejects.toBe(error);
});

test('playback cannot create or start a source until AudioContext resume completes', async () => {
  const resumeGate = Promise.withResolvers<void>();
  const start = mock(() => {});
  const createBufferSource = mock(() => ({ connect() {}, start, stop() {} }));
  const createBuffer = mock(() => ({ duration: 1, getChannelData: () => new Float32Array(1) }));
  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  Object.defineProperty(globalThis, 'AudioContext', {
    configurable: true,
    value: class {
      state: AudioContextState = 'suspended';
      currentTime = 0;
      createBuffer = createBuffer;
      createBufferSource = createBufferSource;
      async resume() {
        await resumeGate.promise;
        this.state = 'running';
      }
      async close() {
        this.state = 'closed';
      }
    },
  });

  const player = new Pcm24kPlayer();
  try {
    const ready = player.prepare();
    expect(player.enqueue('AAA=')).toBe(false);
    expect(createBuffer).not.toHaveBeenCalled();
    expect(createBufferSource).not.toHaveBeenCalled();

    resumeGate.resolve();
    await ready;
    expect(player.enqueue('AAA=')).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    player.close();
    if (original) Object.defineProperty(globalThis, 'AudioContext', original);
    else Reflect.deleteProperty(globalThis, 'AudioContext');
  }
});
