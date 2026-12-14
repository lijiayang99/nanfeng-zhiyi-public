export type RecordedClip = { blob: Blob; mime: string; durationMs: number };
const CANDIDATES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'];

export class Recorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private result: Promise<Blob> | null = null;
  private cancelled = false;
  private startedAt = 0;

  async start(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      throw new Error('Recording is unavailable');
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (this.cancelled) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    this.stream = stream;
    try {
      const mime = CANDIDATES.find(type => MediaRecorder.isTypeSupported(type));
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      const chunks: Blob[] = [];
      this.result = new Promise<Blob>((resolve, reject) => {
        recorder.addEventListener('dataavailable', ({ data }) => {
          if (!this.cancelled && data.size) chunks.push(data);
        });
        recorder.addEventListener('stop', () => {
          this.releaseTracks();
          resolve(new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type || mime || 'audio/webm' }));
        }, { once: true });
        recorder.addEventListener('error', () => {
          this.releaseTracks();
          reject(new Error('Recording failed'));
        }, { once: true });
      });
      // The user may still be recording when the browser signals an error.
      void this.result.catch(() => {});
      recorder.start(250);
      this.recorder = recorder;
      this.startedAt = performance.now();
    } catch (error) {
      this.releaseTracks();
      throw error;
    }
  }

  async stop(): Promise<RecordedClip> {
    if (!this.recorder || !this.result) throw new Error('No recording to stop');
    const durationMs = Math.round(performance.now() - this.startedAt);
    try {
      if (this.recorder.state !== 'inactive') this.recorder.stop();
      const blob = await this.result;
      if (!blob.size) throw new Error('Empty recording');
      return { blob, mime: blob.type, durationMs };
    } finally {
      this.releaseTracks();
      this.recorder = null;
      this.result = null;
    }
  }

  cancel() {
    this.cancelled = true;
    try {
      if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    } finally {
      this.releaseTracks();
      this.recorder = null;
      this.result = null;
    }
  }

  private releaseTracks() {
    this.stream?.getTracks().forEach(track => track.stop());
    this.stream = null;
  }
}
