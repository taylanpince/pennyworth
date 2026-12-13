// Embedded files (base64 data: URIs) in Primer documents. An HTML document carries its images
// inline: the X-Layer document on 2026-12-11 was 852 KB, 500 KB of it six SVGs, one a 316 KB
// unbroken run. Through a Codex agent that one tool result pinned Paperclip's single thread for 15
// minutes, and the board couldn't reach Paperclip. Agents need a document's text, not its images:
// reads get a short placeholder per file, the original is kept here, and publishing puts it back,
// so a new version of the document keeps its images.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Payloads shorter than this stay inline: small icons cost nothing. */
export const MIN_PAYLOAD = 1024;
/** Originals unused for this long are removed when the store opens. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

const DATA_URI = /(data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,)([A-Za-z0-9+/=]+)/g;
const PLACEHOLDER = /pennyworth-embedded-([0-9a-f]{24})/g;

/**
 * Originals by id: on disk when the folder is writable, so a publish after a restart still finds
 * them; in memory only otherwise (reads must never fail over it), and `problem` says why.
 */
export class EmbeddedStore {
  private readonly cache = new Map<string, string>();
  private dir: string | undefined;
  problem: string | undefined;

  constructor(dir: string | undefined) {
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const cutoff = Date.now() - KEEP_MS;
      for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
      }
      this.dir = dir;
    } catch (err) {
      this.problem = String(err).slice(0, 200);
    }
  }

  put(payload: string): string {
    const id = createHash("sha256").update(payload).digest("hex").slice(0, 24);
    if (this.cache.has(id)) return id;
    this.cache.set(id, payload);
    if (this.dir) {
      const file = join(this.dir, id);
      try {
        // Written whole, then renamed, so a crash never leaves half an image to publish.
        if (!existsSync(file)) {
          writeFileSync(`${file}.tmp`, payload, { mode: 0o600 });
          renameSync(`${file}.tmp`, file);
        }
      } catch (err) {
        this.problem = String(err).slice(0, 200);
      }
    }
    return id;
  }

  get(id: string): string | undefined {
    const hit = this.cache.get(id);
    if (hit !== undefined || !this.dir) return hit;
    const file = join(this.dir, id);
    if (!existsSync(file)) return undefined;
    const payload = readFileSync(file, "utf8");
    this.cache.set(id, payload);
    return payload;
  }
}

export type Stripped = { files: number; bytes: number };

/** Replaces every large embedded payload in the strings of `value` with a placeholder. */
export function stripEmbedded<T>(value: T, store: EmbeddedStore, seen: Stripped = { files: 0, bytes: 0 }): T {
  if (typeof value === "string") {
    return value.replace(DATA_URI, (all, prefix: string, payload: string) => {
      if (payload.length < MIN_PAYLOAD) return all;
      seen.files++;
      seen.bytes += payload.length;
      return `${prefix}pennyworth-embedded-${store.put(payload)}`;
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => stripEmbedded(v, store, seen)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripEmbedded(v, store, seen)])) as T;
  return value;
}

/** A tool result with its embedded files replaced, and a note for the agent when any were. */
export function stripResult<T>(result: T, store: EmbeddedStore): T {
  const seen: Stripped = { files: 0, bytes: 0 };
  const out = stripEmbedded(result, store, seen) as T & { content?: unknown };
  if (!seen.files || !Array.isArray(out.content)) return out;
  const note = `${seen.files} embedded file${seen.files === 1 ? "" : "s"} (${Math.round(seen.bytes / 1024)} KB of base64) replaced by pennyworth-embedded-… placeholders. To publish a new version, keep each placeholder exactly as it is: the originals are put back when it's published.`;
  return { ...out, content: [...out.content, { type: "text", text: note }] };
}

/** Puts the originals back into a publish's arguments. Throws when one is unknown, so nothing broken is published. */
export function restoreEmbedded<T>(value: T, store: EmbeddedStore): T {
  const missing = new Set<string>();
  const out = restoreInner(value, store, missing);
  if (missing.size) throw new MissingEmbeddedError([...missing]);
  return out;
}

function restoreInner<T>(value: T, store: EmbeddedStore, missing: Set<string>): T {
  if (typeof value === "string") {
    return value.replace(PLACEHOLDER, (all, id: string) => {
      const payload = store.get(id);
      if (payload === undefined) missing.add(id);
      return payload ?? all;
    }) as T;
  }
  if (Array.isArray(value)) return value.map((v) => restoreInner(v, store, missing)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restoreInner(v, store, missing)])) as T;
  return value;
}

export class MissingEmbeddedError extends Error {
  constructor(readonly ids: string[]) {
    super(`${ids.length} embedded file${ids.length === 1 ? "" : "s"} unknown (${ids.slice(0, 3).join(", ")}${ids.length > 3 ? ", …" : ""}): read the document's version again and publish from that, keeping its placeholders as they are.`);
  }
}
