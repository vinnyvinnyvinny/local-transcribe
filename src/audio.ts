import { spawn } from 'child_process';
import { createRequire } from 'module';

// ffmpeg-static is CJS — use createRequire to import it from an ESM project.
const _require = createRequire(import.meta.url);
const ffmpegBin: string = _require('ffmpeg-static');

/** Both speech engines work on mono audio at this rate. */
export const SAMPLE_RATE = 16000;

/** Error prefix — caught by the server to answer with HTTP 400. */
export const ERR_BAD_AUDIO = 'BAD_AUDIO:';

/** Reads any audio or video file that ffmpeg understands. */
export function decodeAudio(audioPath: string): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpegBin, [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', audioPath,
      '-ar', String(SAMPLE_RATE),
      '-ac', '1',
      '-f', 'f32le',
      'pipe:1',
    ]);

    const chunks: Buffer[] = [];

    ff.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    ff.stderr.on('data', (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) console.error('[ffmpeg]', msg);
    });

    ff.on('error', (err) => {
      reject(new Error(`ffmpeg spawn failed: ${err.message}`));
    });

    ff.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${ERR_BAD_AUDIO} The file could not be read as audio.`));
        return;
      }
      const raw = Buffer.concat(chunks);
      if (raw.byteLength === 0) {
        reject(new Error(`${ERR_BAD_AUDIO} The file contains no audio.`));
        return;
      }
      const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
      resolve(pcm);
    });
  });
}

/** The average (RMS) level of the sound. */
export function loudness(pcm: Float32Array): number {
  let sum = 0;
  for (const sample of pcm) sum += sample * sample;
  return Math.sqrt(sum / Math.max(1, pcm.length));
}
