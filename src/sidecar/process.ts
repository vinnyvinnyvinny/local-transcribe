import { spawn, type ChildProcess } from 'child_process';
import { request } from 'http';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

const STARTUP_TIMEOUT_MS = 120_000;
const KILL_AFTER_MS = 3_000;

export type SidecarState = 'stopped' | 'starting' | 'ready' | 'error';

/** Ask a child process to exit, force it if it does not, and resolve once it is gone. */
export function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return Promise.resolve();
  return new Promise(resolve => {
    const force = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function detectPython(): Promise<string | null> {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const found = await new Promise<boolean>(resolve => {
      const p = spawn(cmd, ['--version'], { stdio: 'ignore' });
      p.on('close', code => resolve(code === 0));
      p.on('error', () => resolve(false));
    });
    if (found) return cmd;
  }
  return null;
}

/** A Python HTTP server on loopback, started on demand and restarted after a crash. */
export class PythonSidecar {
  protected state: SidecarState = 'stopped';
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;

  constructor(
    private readonly name: string,
    private readonly script: string,
    protected readonly port: number,
  ) {}

  getSidecarPid(): number | null {
    return this.child?.pid ?? null;
  }

  /** Extra command-line arguments and environment for the Python process. May throw to refuse to start. */
  protected launchOptions(): { args?: string[]; env?: Record<string, string> } {
    return {};
  }

  protected onPythonMissing(): void {}

  /** Ensure the sidecar is running and healthy. Concurrent callers share one start attempt. */
  ensureReady(): Promise<void> {
    if (this.state === 'ready' && this.child) return Promise.resolve();
    this.starting ??= this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async start(): Promise<void> {
    this.state = 'starting';
    try {
      const python = await detectPython();
      if (!python) {
        this.onPythonMissing();
        throw new Error('Python not found');
      }
      const { args = [], env = {} } = this.launchOptions();
      await this.launch(python, args, env);
      this.state = 'ready';
    } catch (err) {
      this.state = 'error';
      throw err;
    }
  }

  private async launch(python: string, args: string[], env: Record<string, string>): Promise<void> {
    // The .py files sit alongside this file (src/sidecar/ or dist/sidecar/).
    const child = spawn(python, [join(__dirname, this.script), '--port', String(this.port), ...args], {
      env: {
        ...process.env,
        // Packages copied from python:3.11-slim are not on the Debian system Python's path.
        PYTHONPATH: ['/usr/local/lib/python3.11/site-packages', process.env['PYTHONPATH']].filter(Boolean).join(':'),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    console.log(`[${this.name}] Starting ${this.script} on port ${this.port}`);

    let lastError = '';
    child.stdout.on('data', (d: Buffer) => console.log(`[${this.name}]`, d.toString().trim()));
    child.stderr.on('data', (d: Buffer) => {
      const text = d.toString().trim();
      if (text) lastError = text.split('\n').at(-1)!;
      console.error(`[${this.name}:err]`, text);
    });

    const abort = new AbortController();
    const exited = new Promise<never>((_, reject) => {
      const gone = (why: string) => {
        if (this.child === child) {
          this.child = null;
          if (this.state === 'ready') this.state = 'error'; // next ensureReady() restarts it
        }
        reject(new Error(`${this.name} stopped during startup (${why})${lastError ? `: ${lastError}` : ''}`));
      };
      child.once('error', err => gone(err.message));
      child.once('close', (code, signal) => {
        console.warn(`[${this.name}] Process exited (code=${code}, signal=${signal})`);
        gone(signal ?? `exit code ${code}`);
      });
    });
    exited.catch(() => {}); // after startup nobody is waiting on this

    try {
      await Promise.race([exited, this.pollHealth(abort.signal)]);
    } catch (err) {
      await terminate(child);
      throw err;
    } finally {
      abort.abort();
    }
  }

  private async pollHealth(cancelled: AbortSignal): Promise<void> {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (!cancelled.aborted && Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.port}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok && (await res.json() as { status?: string }).status === 'ok') return;
      } catch {
        // Not up yet — keep polling.
      }
      await new Promise(r => setTimeout(r, 500));
    }
    throw new Error(`${this.name} did not become healthy within ${STARTUP_TIMEOUT_MS / 1000} seconds`);
  }

  /**
   * POST raw bytes to the sidecar and return the response body.
   * Uses http.request rather than fetch: undici's 300 s headersTimeout fires before long jobs finish.
   */
  protected post(path: string, body: Buffer, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: this.port,
          path,
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.byteLength },
        },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf-8');
            if (res.statusCode === 200) resolve(text);
            else reject(new Error(`${this.name} failed (HTTP ${res.statusCode}): ${text}`));
          });
        },
      );
      const timer = setTimeout(
        () => req.destroy(new Error(`${this.name} timed out after ${timeoutMs / 60_000} minutes`)),
        timeoutMs,
      );
      req.on('close', () => clearTimeout(timer));
      req.on('error', reject);
      req.end(body);
    });
  }

  /** Stop the process, by force if necessary. Resolves once it has exited. */
  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.state = 'stopped';
    if (child) await terminate(child);
  }
}
