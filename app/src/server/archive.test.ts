import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { ArchiveError, extractSafeZip } from './archive.js';

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

type ZipEntry = { name: string; body: string; mode?: number };
function storedZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name); const body = Buffer.from(entry.body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(20, 6);
    c.writeUInt32LE(body.length, 20); c.writeUInt32LE(body.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE((entry.mode ?? 0o100644) * 0x10000, 38); c.writeUInt32LE(offset, 42);
    const localOut = Buffer.concat([local, name, body]);
    locals.push(localOut); central.push(Buffer.concat([c, name])); offset += localOut.length;
  }
  const directory = Buffer.concat(central); const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(directory.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, eocd]);
}

const limits = { maxEntries: 10, maxExtractedBytes: 1024 * 1024, maxPathDepth: 5, maxCompressionRatio: 100 };

describe('safe ZIP extraction', () => {
  it('extracts regular files and flattens one harmless top-level root logically', () => {
    dir = mkdtempSync(join(tmpdir(), 'ud-archive-'));
    const archive = join(dir, 'source.zip'); const out = join(dir, 'out');
    writeFileSync(archive, storedZip([{ name: 'project/package.json', body: '{"name":"demo"}' }, { name: 'project/src/main.ts', body: 'export {}' }]));
    const extracted = extractSafeZip(archive, out, limits);
    expect(extracted.sourceRoot).toBe(join(out, 'project'));
    expect(readFileSync(join(extracted.sourceRoot, 'package.json'), 'utf8')).toContain('demo');
  });

  it('rejects traversal and symbolic-link entries before writing outside the workspace', () => {
    dir = mkdtempSync(join(tmpdir(), 'ud-archive-'));
    const traversal = join(dir, 'traversal.zip');
    writeFileSync(traversal, storedZip([{ name: '../escape.txt', body: 'no' }]));
    expect(() => extractSafeZip(traversal, join(dir, 'out-a'), limits)).toThrow(ArchiveError);

    const link = join(dir, 'link.zip');
    writeFileSync(link, storedZip([{ name: 'package.json', body: '{}', mode: 0o120777 }]));
    expect(() => extractSafeZip(link, join(dir, 'out-b'), limits)).toThrow(/non-regular/);
  });
});
