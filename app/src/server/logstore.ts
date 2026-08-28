import { createWriteStream, readSync, openSync, closeSync, existsSync, statSync, mkdirSync, type WriteStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import type { Redactor } from './crypto.js';

/**
 * Durable run logs (plan §10, §16). Logs live in append-mode files, never
 * SQLite blobs. Reads are bounded and resume from a server-issued byte offset.
 */

export class LogStore {
  private dir: string;
  private writers = new Map<string, WriteStream>();
  private emitters = new Map<string, EventEmitter>();
  private offsets = new Map<string, number>();

  constructor(dataDir: string) {
    this.dir = resolve(dataDir, 'logs');
    mkdirSync(this.dir, { recursive: true });
  }

  pathFor(runId: string): string {
    return join(this.dir, `${runId}.log`);
  }

  private emitter(runId: string): EventEmitter {
    let e = this.emitters.get(runId);
    if (!e) {
      e = new EventEmitter();
      e.setMaxListeners(200);
      this.emitters.set(runId, e);
    }
    return e;
  }

  /** Append a chunk (already redacted by the caller's Redactor). */
  append(runId: string, chunk: string | Buffer): void {
    let w = this.writers.get(runId);
    if (!w) {
      // O_APPEND semantics: multiple processes may append safely.
      try {
        mkdirSync(this.dir, { recursive: true });
        w = createWriteStream(this.pathFor(runId), { flags: 'a' });
        w.on('error', () => {}); // log writes must never crash the queue
        this.writers.set(runId, w);
        this.offsets.set(runId, existsSync(this.pathFor(runId)) ? statSync(this.pathFor(runId)).size : 0);
      } catch {
        return;
      }
    }
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    w.write(buf);
    const next = (this.offsets.get(runId) ?? 0) + buf.length;
    this.offsets.set(runId, next);
    this.emitter(runId).emit('append', { offset: next, data: buf.toString('utf8') });
  }

  appendLine(runId: string, line: string, redactor?: Redactor): void {
    this.append(runId, (redactor ? redactor.redact(line) : line) + '\n');
  }

  /** Bounded read starting at a byte offset. */
  read(runId: string, offset = 0, maxBytes = 256 * 1024): { data: string; nextOffset: number; size: number; reset: boolean } {
    const path = this.pathFor(runId);
    if (!existsSync(path)) return { data: '', nextOffset: 0, size: 0, reset: false };
    const size = statSync(path).size;
    if (offset > size) {
      // File shrank (shouldn't happen) — reset to a tail window.
      offset = Math.max(0, size - maxBytes);
      const res = this.read(runId, offset, maxBytes);
      return { ...res, reset: true };
    }
    const fd = openSync(path, 'r');
    try {
      const toRead = Math.min(maxBytes, size - offset);
      const buf = Buffer.alloc(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, offset);
      return {
        data: buf.subarray(0, bytesRead).toString('utf8'),
        nextOffset: offset + bytesRead,
        size,
        reset: false,
      };
    } finally {
      closeSync(fd);
    }
  }

  subscribe(runId: string, listener: (event: { offset: number; data: string }) => void): () => void {
    const e = this.emitter(runId);
    e.on('append', listener);
    return () => e.off('append', listener);
  }

  /** Close the writer for a finished run; subscriptions stay open for late readers. */
  finish(runId: string): void {
    const w = this.writers.get(runId);
    if (w) {
      w.end();
      this.writers.delete(runId);
    }
  }

  size(runId: string): number {
    const p = this.pathFor(runId);
    return existsSync(p) ? statSync(p).size : 0;
  }
}
