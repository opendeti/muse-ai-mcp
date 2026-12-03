import { mkdir, open, readFile, stat, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { STALE_LOCK_GRACE_MS } from "../config/constants.js";
import { MuseError } from "../domain/errors.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function tryClearStaleLock(lockFile: string, staleGraceMs = STALE_LOCK_GRACE_MS): Promise<void> {
  try {
    const raw = (await readFile(lockFile, "utf8")).trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isInteger(pid) && pid > 0) {
      if (isProcessAlive(pid)) return;
    } else {
      const info = await stat(lockFile);
      if (Date.now() - info.mtimeMs < staleGraceMs) return;
    }
    await unlink(lockFile);
  } catch {
    // Another process may have already released or replaced the lock file.
  }
}

export class FileLockHandle {
  private released = false;

  constructor(
    private readonly handle: FileHandle,
    private readonly lockFile: string,
  ) {}

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.handle.close().catch(() => undefined);
    await unlink(this.lockFile).catch(() => undefined);
  }
}

export async function acquireFileLock(
  lockFile: string,
  timeoutMs: number,
  description = lockFile,
): Promise<FileLockHandle> {
  await mkdir(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const handle = await open(lockFile, "wx");
      await handle.writeFile(`${process.pid}\n`);
      return new FileLockHandle(handle, lockFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await tryClearStaleLock(lockFile);
      await sleep(150);
    }
  }

  throw new MuseError(
    "browser_error",
    `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for file lock: ${description}`,
    { retryable: true },
  );
}

export async function withFileLock<T>(
  lockFile: string,
  timeoutMs: number,
  operation: () => Promise<T>,
  description?: string,
): Promise<T> {
  const lock = await acquireFileLock(lockFile, timeoutMs, description);
  try {
    return await operation();
  } finally {
    await lock.release();
  }
}

export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);

    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }
}
