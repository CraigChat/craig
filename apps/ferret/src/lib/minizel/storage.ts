const ROOT_NAME = 'minizel';

const STALE_AFTER_MS = 60 * 60 * 1000;

const lockName = (id: string) => `minizel:${id}`;

export async function canUseTempStorage(): Promise<boolean> {
  try {
    if (typeof FileSystemFileHandle === 'undefined' || !('createWritable' in FileSystemFileHandle.prototype) || !navigator.locks) return false;
    await navigator.storage.getDirectory();
    return true;
  } catch {
    return false;
  }
}

export async function listFiles(directory: FileSystemDirectoryHandle): Promise<File[]> {
  const files: File[] = [];
  for await (const handle of directory.values()) {
    if (handle.kind === 'file') files.push(await handle.getFile());
  }
  return files.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
}

export class TempRun {
  private constructor(
    private id: string,
    private root: FileSystemDirectoryHandle,
    readonly directory: FileSystemDirectoryHandle,
    private releaseLock: () => void
  ) {}

  static async create(): Promise<TempRun> {
    const id = `${Date.now()}-${crypto.randomUUID()}`;

    const releaseLock = await new Promise<() => void>((resolve, reject) => {
      navigator.locks.request(lockName(id), () => new Promise<void>((release) => resolve(release))).catch(reject);
    });

    try {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT_NAME, { create: true });
      return new TempRun(id, root, await root.getDirectoryHandle(id, { create: true }), releaseLock);
    } catch (e) {
      releaseLock();
      throw e;
    }
  }

  release(): void {
    this.releaseLock();
  }

  async remove(): Promise<void> {
    try {
      await this.root.removeEntry(this.id, { recursive: true });
    } catch (e) {
      console.warn('[Minizel] Failed to remove temporary files, will retry later', e);
    } finally {
      this.releaseLock();
    }
  }
}

async function lastUsed(id: string, directory: FileSystemDirectoryHandle): Promise<number> {
  const files = await listFiles(directory);
  return Math.max(parseInt(id, 10) || 0, ...files.map((f) => f.lastModified));
}

export async function removeStaleRuns(): Promise<void> {
  if (!(await canUseTempStorage())) return;
  try {
    const storageRoot = await navigator.storage.getDirectory();
    const root = await storageRoot.getDirectoryHandle(ROOT_NAME).catch(() => null);
    if (!root) return;

    const runs: FileSystemDirectoryHandle[] = [];
    for await (const handle of root.values()) {
      if (handle.kind === 'directory') runs.push(handle);
    }

    for (const run of runs) {
      await navigator.locks.request(lockName(run.name), { ifAvailable: true }, async (lock) => {
        if (!lock) return;
        try {
          if (Date.now() - (await lastUsed(run.name, run)) > STALE_AFTER_MS) await root.removeEntry(run.name, { recursive: true });
        } catch (e) {
          console.warn(`[Minizel] Failed to remove stale run ${run.name}`, e);
        }
      });
    }
  } catch (e) {
    console.warn('[Minizel] Failed to clean up temporary files', e);
  }
}

export function downloadUrl(url: string, fileName: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
