import { setTimeout as sleep } from 'timers/promises';

const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 60 * 60_000;

/**
 * Downloads the default model when the service starts. A computer may start before its network does, so
 * a failure is tried again, less and less often.
 *
 * @param download finishes when the download does, whether or not it worked
 */
export async function downloadUntilReady(
  isReady: () => boolean,
  download: () => Promise<void>,
  { signal, retryMs = FIRST_RETRY_MS }: { signal?: AbortSignal; retryMs?: number } = {},
): Promise<void> {
  for (let wait = retryMs; !isReady(); wait = Math.min(wait * 2, LONGEST_RETRY_MS)) {
    await download();
    if (isReady() || signal?.aborted) return;
    console.log(`[server] The default model is not ready. Trying again in ${Math.round(wait / 1000)} seconds`);
    try {
      await sleep(wait, undefined, { signal, ref: false });
    } catch {
      return; // the service is stopping
    }
  }
}
