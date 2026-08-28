import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';

/** Security limits for ZIP conversion inputs (plan §7.3/§19). */
export type ArchiveLimits = {
  maxEntries: number;
  maxExtractedBytes: number;
  maxPathDepth: number;
  maxCompressionRatio: number;
};

export class ArchiveError extends Error {}

type Entry = { path: string; method: number; compressedSize: number; uncompressedSize: number; localOffset: number; externalAttributes: number; isDirectory: boolean };
const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function u16(b: Buffer, n: number) { return b.readUInt16LE(n); }
function u32(b: Buffer, n: number) { return b.readUInt32LE(n); }

function locateEocd(bytes: Buffer): number {
  const start = Math.max(0, bytes.length - 65_557);
  for (let i = bytes.length - 22; i >= start; i--) if (u32(bytes, i) === EOCD) return i;
  throw new ArchiveError('ZIP end-of-central-directory record is missing');
}

function safePath(name: string, limits: ArchiveLimits): string {
  if (!name || name.includes('\0') || name.includes('\\')) throw new ArchiveError(`unsafe ZIP entry name: ${JSON.stringify(name)}`);
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new ArchiveError(`absolute ZIP entry path: ${name}`);
  const parts = name.split('/').filter(Boolean);
  if (parts.some((part) => part === '.' || part === '..')) throw new ArchiveError(`path traversal ZIP entry: ${name}`);
  if (parts.length > limits.maxPathDepth) throw new ArchiveError(`ZIP entry exceeds path depth limit: ${name}`);
  return parts.join('/');
}

function entriesFromZip(bytes: Buffer, limits: ArchiveLimits): Entry[] {
  const eocd = locateEocd(bytes);
  const count = u16(bytes, eocd + 10);
  const directorySize = u32(bytes, eocd + 12);
  let offset = u32(bytes, eocd + 16);
  // ZIP64 uses sentinel values and deliberately is not accepted in v1: it
  // avoids ambiguous offsets and removes a frequent archive-bomb escape.
  if (count === 0xffff || offset === 0xffffffff || directorySize === 0xffffffff) throw new ArchiveError('ZIP64 archives are not supported');
  if (count > limits.maxEntries || offset + directorySize > bytes.length) throw new ArchiveError('ZIP central directory exceeds configured limits');
  const entries: Entry[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > bytes.length || u32(bytes, offset) !== CENTRAL) throw new ArchiveError('invalid ZIP central-directory entry');
    const method = u16(bytes, offset + 10);
    const compressedSize = u32(bytes, offset + 20);
    const uncompressedSize = u32(bytes, offset + 24);
    const nameLength = u16(bytes, offset + 28);
    const extraLength = u16(bytes, offset + 30);
    const commentLength = u16(bytes, offset + 32);
    const externalAttributes = u32(bytes, offset + 38);
    const localOffset = u32(bytes, offset + 42);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > bytes.length || localOffset === 0xffffffff) throw new ArchiveError('truncated or ZIP64 archive entry');
    const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const isDirectory = rawName.endsWith('/');
    const path = safePath(rawName, limits);
    // Unix file type is stored in the upper 16 bits. Reject symlinks, devices,
    // sockets, and any non-regular non-directory special entry before writing.
    const fileType = (externalAttributes >>> 16) & 0o170000;
    if (fileType && fileType !== 0o100000 && fileType !== 0o040000) throw new ArchiveError(`non-regular ZIP entry rejected: ${path}`);
    if (!isDirectory && method !== 0 && method !== 8) throw new ArchiveError(`unsupported ZIP compression method for ${path}`);
    if (compressedSize === 0 ? uncompressedSize > 0 : uncompressedSize / compressedSize > limits.maxCompressionRatio) throw new ArchiveError(`ZIP compression ratio exceeds limit: ${path}`);
    total += uncompressedSize;
    if (total > limits.maxExtractedBytes) throw new ArchiveError('ZIP extracted-size limit exceeded');
    entries.push({ path, method, compressedSize, uncompressedSize, localOffset, externalAttributes, isDirectory });
    offset = end;
  }
  return entries;
}

function entryData(bytes: Buffer, entry: Entry): Buffer {
  const offset = entry.localOffset;
  if (offset + 30 > bytes.length || u32(bytes, offset) !== LOCAL) throw new ArchiveError(`invalid ZIP local header: ${entry.path}`);
  const nameLength = u16(bytes, offset + 26);
  const extraLength = u16(bytes, offset + 28);
  const start = offset + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > bytes.length) throw new ArchiveError(`truncated ZIP entry data: ${entry.path}`);
  const compressed = bytes.subarray(start, end);
  const data = entry.method === 0 ? compressed : inflateRawSync(compressed);
  if (data.length !== entry.uncompressedSize) throw new ArchiveError(`ZIP entry size mismatch: ${entry.path}`);
  return data;
}

/** Extract only regular files under `destination`, then flatten one harmless root. */
export function extractSafeZip(zipPath: string, destination: string, limits: ArchiveLimits): { files: string[]; sourceRoot: string } {
  const bytes = readFileSync(zipPath);
  const entries = entriesFromZip(bytes, limits);
  if (!entries.some((e) => !e.isDirectory)) throw new ArchiveError('ZIP contains no files');
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const dest = resolve(destination);
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory || !entry.path) continue;
    const out = resolve(dest, entry.path);
    if (out !== dest && !out.startsWith(dest + sep)) throw new ArchiveError(`ZIP output escaped workspace: ${entry.path}`);
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    writeFileSync(out, entryData(bytes, entry), { mode: 0o600, flag: 'wx' });
    files.push(entry.path);
  }
  const roots = new Set(files.map((p) => p.split('/')[0]!));
  const markerAtRoot = files.includes('package.json');
  if (!markerAtRoot && roots.size === 1) {
    const root = [...roots][0]!;
    const rootPath = resolve(dest, root);
    // The extracted root is known to be beneath destination; sourceRoot tells
    // callers where conversion source lives without moving attacker files.
    if (relative(dest, rootPath).startsWith('..')) throw new ArchiveError('invalid ZIP root');
    return { files, sourceRoot: rootPath };
  }
  return { files, sourceRoot: dest };
}
