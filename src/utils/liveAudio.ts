export async function requestLiveMicrophone(
  mediaDevices: Pick<MediaDevices, 'getUserMedia'>,
  isCurrent: () => boolean = () => true
): Promise<MediaStream> {
  try {
    return await mediaDevices.getUserMedia({
      audio: {
        echoCancellation: { ideal: true },
        noiseSuppression: { ideal: true },
        autoGainControl: { ideal: true },
      },
    });
  } catch (err) {
    if (
      !(err instanceof Error) ||
      (err.name !== 'OverconstrainedError' && err.name !== 'NotSupportedError') ||
      !isCurrent()
    ) {
      throw err;
    }
    return mediaDevices.getUserMedia({ audio: true });
  }
}

export async function resumeAudioContext(
  context: Pick<AudioContext, 'state' | 'resume'>,
  timeoutMs = 3000
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (context.state !== 'running') {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Audio startup timed out. Try starting the session again.'));
        }, timeoutMs);
      });
      await Promise.race([context.resume(), timeout]);
    }
    if (context.state !== 'running') {
      throw new Error('Audio is not running. Try starting the session again.');
    }
  } finally {
    clearTimeout(timer);
  }
}
