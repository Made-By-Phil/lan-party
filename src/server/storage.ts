// Per-game persistent storage behind `ctx.storage` (PRD-1 M13).
//
// Synchronous for the game: reads come from memory, writes land in memory at
// once and reach disk on a short debounce, and are flushed when a round ends
// and when the host shuts down. Values cross the sandbox boundary as JSON
// strings, which is also how they are measured against the quota.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Per game, measured as the size of the stored JSON document. */
export const STORAGE_QUOTA_BYTES = 256 * 1024;
const FLUSH_DEBOUNCE_MS = 500;

/** What the sandbox needs from a store. Values are JSON text. */
export interface GameStorage {
  get(key: string): string | undefined;
  /** Throws (with a message meant for the game author) when over quota. */
  set(key: string, json: string): void;
  delete(key: string): void;
  /** Write pending changes now. No-op for stores with nothing to persist. */
  flush(): void;
}

/** Bytes the whole store would take on disk, as `{"key":value,...}`. */
function docBytes(entries: Map<string, string>): number {
  let n = 2; // {}
  for (const [k, v] of entries) n += Buffer.byteLength(JSON.stringify(k)) + 1 + Buffer.byteLength(v) + 1;
  return entries.size > 0 ? n - 1 : n;
}

/** Shared quota logic for the in-memory and on-disk stores. */
export class MemoryStorage implements GameStorage {
  protected entries = new Map<string, string>();
  protected bytes = 2;
  readonly quota: number;

  constructor(quota = STORAGE_QUOTA_BYTES) {
    this.quota = quota;
  }

  get(key: string): string | undefined {
    return this.entries.get(key);
  }

  set(key: string, json: string): void {
    const next = new Map(this.entries);
    next.set(key, json);
    const bytes = docBytes(next);
    if (bytes > this.quota) {
      throw new Error(
        `ctx.storage is full: writing "${key.slice(0, 40)}" would use ${bytes} bytes ` +
          `of this game's ${this.quota}-byte quota`,
      );
    }
    this.entries = next;
    this.bytes = bytes;
    this.changed();
  }

  delete(key: string): void {
    if (!this.entries.delete(key)) return;
    this.bytes = docBytes(this.entries);
    this.changed();
  }

  /** Current size of the stored document. */
  get size(): number {
    return this.bytes;
  }

  flush(): void {}

  protected changed(): void {}
}

/** Path of one game's store under a storage root: `<root>/<scope>/<name>.json`. */
export function storageFile(root: string, gameId: string): string {
  const [scope, name] = gameId.includes("/") ? gameId.split("/", 2) : ["local", gameId];
  return join(root, scope!, `${name}.json`);
}

/** A store persisted to `.lan-party/storage/<scope>/<name>.json`. */
export class FileStorage extends MemoryStorage {
  readonly file: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(file: string, quota = STORAGE_QUOTA_BYTES) {
    super(quota);
    this.file = file;
    if (!existsSync(file)) return;
    try {
      const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (doc && typeof doc === "object" && !Array.isArray(doc)) {
        for (const [k, v] of Object.entries(doc)) {
          if (v !== undefined) this.entries.set(k, JSON.stringify(v));
        }
        this.bytes = docBytes(this.entries);
      }
    } catch (err) {
      // A corrupt store must not stop the game from starting. Keep the file
      // aside so the data is not silently destroyed by the next write.
      console.warn(`[lan-party] ignoring unreadable game storage ${file}: ${(err as Error).message}`);
      try {
        renameSync(file, `${file}.corrupt`);
      } catch {
        // best effort
      }
    }
  }

  protected override changed(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, FLUSH_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  override flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return;
    this.dirty = false;
    try {
      if (this.entries.size === 0) {
        rmSync(this.file, { force: true });
        return;
      }
      mkdirSync(dirname(this.file), { recursive: true });
      const body = `{${[...this.entries].map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(",")}}`;
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, body);
      renameSync(tmp, this.file);
    } catch (err) {
      console.error(`[lan-party] failed to save game storage ${this.file}: ${(err as Error).message}`);
    }
  }
}

/** One store per game id, kept for the life of the host so rounds share it. */
export class StorageRegistry {
  private stores = new Map<string, FileStorage>();
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  for(gameId: string): FileStorage {
    let s = this.stores.get(gameId);
    if (!s) {
      s = new FileStorage(storageFile(this.root, gameId));
      this.stores.set(gameId, s);
    }
    return s;
  }

  flushAll(): void {
    for (const s of this.stores.values()) s.flush();
  }
}

/**
 * Wipe stored game data (`lan-party reset-game-data`). With an id, that game
 * only; a bare name matches any scope, and must be unambiguous. Returns the ids
 * that were wiped.
 */
export function resetGameData(root: string, game?: string): string[] {
  if (!existsSync(root)) return [];
  const all: string[] = [];
  for (const scope of readdirSync(root, { withFileTypes: true })) {
    if (!scope.isDirectory()) continue;
    for (const f of readdirSync(join(root, scope.name))) {
      if (f.endsWith(".json")) all.push(`${scope.name}/${f.slice(0, -5)}`);
    }
  }
  let targets = all;
  if (game) {
    const want = game.trim().toLowerCase();
    targets = want.includes("/") ? all.filter((id) => id === want) : all.filter((id) => id.split("/")[1] === want);
    if (targets.length > 1) {
      throw new Error(`"${game}" matches ${targets.join(", ")} — name one with its scope`);
    }
  }
  for (const id of targets) rmSync(storageFile(root, id), { force: true });
  return targets;
}
