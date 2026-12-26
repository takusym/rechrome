import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readExtensionTokenFromProfile, decodeSnappy } from "./extension-token.ts";

const ext = "a".repeat(32), token = "b".repeat(43), old = "c".repeat(43);
const key = (id = ext) => Buffer.from(`_chrome-extension://${id}\0\x01auth-token`, "latin1");
const v = (n: number) => { const a = []; do { a.push((n & 127) | (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while(n); return Buffer.from(a); };
const cat = (...b: Buffer[]) => Buffer.concat(b);
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
function dataBlock(rows: [Buffer, Buffer][]) {
  let previous = Buffer.alloc(0);
  return cat(...rows.map(([k, value]) => {
    let shared = 0; while(shared < Math.min(k.length, previous.length) && k[shared] === previous[shared]) shared++;
    const b = cat(v(shared), v(k.length - shared), v(value.length), k.subarray(shared), value); previous = k; return b;
  }), u32(0), u32(1));
}
function sst(seq: number, value: string, compressed = false) {
  const tag = Buffer.alloc(8); tag.writeBigUInt64LE(BigInt(seq) * 256n + 1n);
  const raw = dataBlock([
    [cat(Buffer.from(`_chrome-extension://${ext}\0\x01aaa`, 'latin1'), tag), Buffer.from('unrelated')],
    [cat(key(), tag), Buffer.from('\x01' + value)],
  ]);
  // A valid Snappy literal stream (also exercises long-literal lengths).
  const data = compressed ? cat(v(raw.length), Buffer.from([240, raw.length - 1]), raw) : raw;
  const index = dataBlock([[Buffer.from('z'), cat(v(0), v(data.length))]]);
  const footer = Buffer.alloc(48); cat(v(0), v(0), v(data.length + 5), v(index.length)).copy(footer);
  footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
  return cat(data, Buffer.from([compressed ? 1 : 0, 0, 0, 0, 0]), index, Buffer.alloc(5), footer);
}
function wal(seq: number, id: string, value: string | null) {
  const h = Buffer.alloc(12); h.writeBigUInt64LE(BigInt(seq)); h.writeUInt32LE(1, 8);
  const k = key(id), val = Buffer.from('\x01' + value);
  const payload = cat(h, Buffer.from([value === null ? 0 : 1]), v(k.length), k, ...(value === null ? [] : [v(val.length), val]));
  const header = Buffer.alloc(7); header.writeUInt16LE(payload.length, 4); header[6] = 1;
  return cat(header, payload);
}
function fixture(run: (dir: string, read: () => string | null) => void) {
  const root = mkdtempSync(join(tmpdir(), 'rech-token-'));
  const dir = join(root, 'Profile 2', 'Local Storage', 'leveldb'); mkdirSync(dir, {recursive:true});
  try { run(dir, () => readExtensionTokenFromProfile(root, 'Profile 2', ext)); } finally { rmSync(root, {recursive:true, force:true}); }
}
type Row = [key: Buffer, seq: number, value: string | null]; // null = deleted
const internal = (k: Buffer, seq: bigint, type: number) => { const tag = Buffer.alloc(8); tag.writeBigUInt64LE(seq * 256n + BigInt(type)); return cat(k, tag); };
/** The index key LevelDB writes after a block: a key made as short as it can be, from the block's last one to before the next block's first. */
function indexKey(last: Row, next?: Row) {
  const [k, seq, value] = last, n = next?.[0];
  let i = 0; while (n && i < Math.min(k.length, n.length) && k[i] === n[i]) i++;
  if (i < k.length - 1 && (!n || (i < n.length && k[i]! + 1 < n[i]!))) return internal(cat(k.subarray(0, i), Buffer.from([k[i]! + 1])), 2n ** 56n - 1n, 1);
  return internal(k, BigInt(seq), value === null ? 0 : 1);
}
/** A table with these blocks of sorted rows (one key: newest version first). The `damaged` ones can't be decoded; -1 is the index, -2 its last entry. */
function table(blocks: Row[][], damaged: number[] = []) {
  const parts: Buffer[] = [], index: [Buffer, Buffer][] = [];
  let at = 0;
  blocks.forEach((rows, i) => {
    const data = dataBlock(rows.map(([k, seq, value]) => [internal(k, BigInt(seq), value === null ? 0 : 1), Buffer.from(value === null ? '' : '\x01' + value)]));
    index.push([indexKey(rows.at(-1)!, blocks[i + 1]?.[0]), cat(v(at), v(data.length))]);
    parts.push(data, Buffer.from([damaged.includes(i) ? 9 : 0, 0, 0, 0, 0])); at += data.length + 5;
  });
  const indexData = dataBlock(index), footer = Buffer.alloc(48);
  if (damaged.includes(-2)) indexData[dataBlock(index.slice(0, -1)).length - 8] = 127; // shares more with the key before than that key has
  cat(v(0), v(0), v(at), v(indexData.length)).copy(footer); footer.writeBigUInt64LE(0xdb4775248b80fb57n, 40);
  return cat(...parts, indexData, Buffer.from([damaged.includes(-1) ? 9 : 0, 0, 0, 0, 0]), footer);
}
const row = (k: string, seq = 1, value: string | null = 'unrelated'): Row => [Buffer.from(k, 'latin1'), seq, value];
const own = (name: string) => `_chrome-extension://${ext}\0\x01${name}`;
test('decodes overlapping Snappy copies and rejects truncated blocks', () => {
  expect(decodeSnappy(Buffer.from([5, 0, 97, 1, 1])).toString()).toBe('aaaaa');
  expect(() => decodeSnappy(Buffer.from([5, 0, 97]))).toThrow();
});
test('newest sequence wins across compressed SST files regardless of filename', () => fixture((dir, read) => {
  writeFileSync(join(dir, '000010.ldb'), sst(100, old));
  writeFileSync(join(dir, '000002.ldb'), sst(200, token, true));
  expect(read()).toBe(token);
}));
test('WAL updates and deletions override SST; other origins never supply the token', () => fixture((dir, read) => {
  writeFileSync(join(dir, '000010.ldb'), sst(100, old));
  writeFileSync(join(dir, '000011.log'), cat(wal(200, ext, token), wal(300, 'd'.repeat(32), old)));
  expect(read()).toBe(token);
  writeFileSync(join(dir, '000012.log'), wal(400, ext, null));
  expect(read()).toBeNull();
}));
test('malformed table does not return a stale token from other files', () => fixture((dir, read) => {
  writeFileSync(join(dir, '000010.ldb'), sst(100, old));
  writeFileSync(join(dir, '000011.ldb'), Buffer.from('broken'));
  expect(read()).toBeNull();
}));
test('finds the token wherever it lies in a table, however the table is cut into blocks', () => fixture((dir, read) => {
  const others = ['META:https://a.test', own('aaa'), own('auth-toke'), own('auth-token2'), own('zzz'), '_https://a.test\0\x01theme'].map(k => row(k));
  const rows = [...others, row(`_chrome-extension://${'b'.repeat(32)}\0\x01auth-token`, 9, old), row(own('auth-token'), 7, token)].sort((a, b) => a[0].compare(b[0]));
  for (let cuts = 0; cuts < 1 << (rows.length - 1); cuts++) {
    const blocks: Row[][] = [[]];
    rows.forEach((r, i) => { blocks.at(-1)!.push(r); if (cuts & (1 << i)) blocks.push([]); });
    writeFileSync(join(dir, '000010.ldb'), table(blocks));
    expect(read()).toBe(token);
    writeFileSync(join(dir, '000010.ldb'), table(blocks.map(b => b.filter(r => r[1] !== 7)).filter(b => b.length)));
    expect(read()).toBeNull();
  }
}));
test('the newest version of the token counts when its versions go on in the next blocks', () => fixture((dir, read) => {
  const versions = (newest: string | null) => [
    [row(own('aaa')), row(own('auth-token'), 300, newest)], [row(own('auth-token'), 200, old)], [row(own('auth-token'), 100, old), row(own('zzz'))],
  ];
  writeFileSync(join(dir, '000010.ldb'), table(versions(token)));
  expect(read()).toBe(token);
  writeFileSync(join(dir, '000010.ldb'), table(versions(null)));
  expect(read()).toBeNull();
  // Not compacted yet: a newer table without the token, and an older one that still has it.
  writeFileSync(join(dir, '000009.ldb'), table([[row(own('auth-token'), 50, old)]]));
  writeFileSync(join(dir, '000011.ldb'), table([[row(own('aaa'), 400)], [row(own('zzz'), 401)]]));
  expect(read()).toBeNull();
}));
const site = [[row('META:https://a.test')], [row(own('aaa'))], [row(own('auth-a')), row(own('auth-token'), 7, token)], [row(own('zzz'))], [row('_https://a.test\0\x01theme')]];
test('reads only the block that can hold the token, not the localStorage of every other site', () => fixture((dir, read) => {
  writeFileSync(join(dir, '000010.ldb'), table(site, [0, 1, 3, 4]));
  expect(read()).toBe(token);
}));
test('damage where a newer token could be never gives the older one', () => fixture((dir, read) => {
  writeFileSync(join(dir, '000009.ldb'), sst(5, old));
  for (const damaged of [2, -1, -2]) { // the token's block, the index, an index entry behind the token's
    writeFileSync(join(dir, '000010.ldb'), table(site, [damaged]));
    expect(read()).toBeNull();
  }
  writeFileSync(join(dir, '000010.ldb'), table([[row(own('aaa'))], [row(own('auth-a')), row(own('auth-z'))], [row(own('zzz'))]], [1]));
  expect(read()).toBeNull();
  writeFileSync(join(dir, '000010.ldb'), table([[row(own('auth-token'), 300, token)], [row(own('auth-token'), 200, old), row(own('zzz'))]], [1]));
  expect(read()).toBeNull();
}));
test('reads the Chromium 156+ SQLite LocalStorage store; other origins never supply the token', () => {
  const { Database } = require('bun:sqlite');
  const root = mkdtempSync(join(tmpdir(), 'rech-token-'));
  mkdirSync(join(root, 'Profile 2'), {recursive:true});
  try {
    const db = new Database(join(root, 'Profile 2', 'LocalStorage'));
    db.run('PRAGMA journal_mode=WAL'); // As Chrome writes it; a plain read-only open then fails.
    db.run('CREATE TABLE maps(row_id INTEGER PRIMARY KEY AUTOINCREMENT,storage_key BLOB NOT NULL,last_accessed INTEGER,last_modified INTEGER,total_size INTEGER)');
    db.run('CREATE TABLE map_entries(map_id INTEGER NOT NULL,value_compression_type INTEGER NOT NULL,key BLOB NOT NULL,value BLOB NOT NULL,PRIMARY KEY(map_id, key)) WITHOUT ROWID');
    const k = Buffer.from('\x01auth-token', 'latin1');
    db.run('INSERT INTO maps(row_id, storage_key) VALUES (1, ?), (2, ?)', [Buffer.from(`chrome-extension://${'d'.repeat(32)}/`), Buffer.from(`chrome-extension://${ext}/`)]);
    db.run('INSERT INTO map_entries VALUES (1, 0, ?, ?)', [k, Buffer.from('\x01' + old, 'latin1')]);
    db.close();
    const read = () => readExtensionTokenFromProfile(root, 'Profile 2', ext);
    expect(read()).toBeNull();
    const db2 = new Database(join(root, 'Profile 2', 'LocalStorage'));
    db2.run('INSERT INTO map_entries VALUES (2, 0, ?, ?)', [k, Buffer.from('\x01' + token, 'latin1')]);
    db2.close();
    expect(read()).toBe(token);
  } finally { rmSync(root, {recursive:true, force:true}); }
});
test('reads a token still in the SQLite -wal file while Chrome has the store open', () => {
  const { Database } = require('bun:sqlite');
  const root = mkdtempSync(join(tmpdir(), 'rech-token-'));
  mkdirSync(join(root, 'Default'), {recursive:true});
  // Chrome's connection: WAL, nothing checkpointed into the main file yet.
  const chrome = new Database(join(root, 'Default', 'LocalStorage'));
  try {
    chrome.run('PRAGMA journal_mode=WAL');
    chrome.run('PRAGMA wal_autocheckpoint=0');
    chrome.run('CREATE TABLE maps(row_id INTEGER PRIMARY KEY AUTOINCREMENT,storage_key BLOB NOT NULL,last_accessed INTEGER,last_modified INTEGER,total_size INTEGER)');
    chrome.run('CREATE TABLE map_entries(map_id INTEGER NOT NULL,value_compression_type INTEGER NOT NULL,key BLOB NOT NULL,value BLOB NOT NULL,PRIMARY KEY(map_id, key)) WITHOUT ROWID');
    chrome.run('PRAGMA wal_checkpoint(TRUNCATE)');
    chrome.run('INSERT INTO maps(row_id, storage_key) VALUES (1, ?)', [Buffer.from(`chrome-extension://${ext}/`)]);
    chrome.run('INSERT INTO map_entries VALUES (1, 0, ?, ?)', [Buffer.from('\x01auth-token', 'latin1'), Buffer.from('\x01' + token, 'latin1')]);
    expect(readExtensionTokenFromProfile(root, 'Default', ext)).toBe(token);
  } finally { chrome.close(); rmSync(root, {recursive:true, force:true}); }
});
