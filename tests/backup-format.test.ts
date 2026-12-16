import { randomBytes } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { describe, expect, it } from 'vitest';
import { BACKUP_FORMAT, BackupError, decryptStream, encryptStream } from '../src/backup/format.ts';

const PASS = 'correct horse battery';
const VERSION = '1.2.3';
const CHUNK_WIRE = 65536 + 20;
const HEADER_LEN = 37 + VERSION.length;

async function run(t: Transform, input: Buffer, piece = 100000): Promise<Buffer> {
  const parts: Buffer[] = [];
  const pieces: Buffer[] = [];
  for (let i = 0; i < input.length; i += piece) pieces.push(input.subarray(i, i + piece));
  await pipeline(
    Readable.from(pieces),
    t,
    async (src) => {
      for await (const c of src) parts.push(c);
    },
  );
  return Buffer.concat(parts);
}

const encrypt = (data: Buffer) => run(encryptStream(PASS, VERSION), data);
const decrypt = (data: Buffer, pass = PASS, piece?: number) => run(decryptStream(pass), data, piece);

describe('backup format', () => {
  it.each([0, 1, 65536, 1024 * 1024 + 7])('round trips %i bytes with the header', async (n) => {
    const data = randomBytes(n);
    const enc = await encrypt(data);
    const t = decryptStream(PASS);
    let header: unknown;
    t.on('header', (h) => (header = h));
    expect((await run(t, enc)).equals(data)).toBe(true);
    expect(header).toEqual({ format: BACKUP_FORMAT, gaVersion: VERSION });
  });

  it('reads a file arriving in tiny pieces', async () => {
    const data = randomBytes(70000);
    expect((await decrypt(await encrypt(data), PASS, 7)).equals(data)).toBe(true);
  });

  it('two encryptions of one input differ', async () => {
    const data = randomBytes(100);
    expect((await encrypt(data)).equals(await encrypt(data))).toBe(false);
  });

  it('wrong passphrase', async () => {
    const enc = await encrypt(randomBytes(100));
    await expect(decrypt(enc, 'another passphrase')).rejects.toThrow(new BackupError('wrong passphrase, or the file is damaged'));
  });

  it('a flipped byte in a middle chunk', async () => {
    const enc = await encrypt(randomBytes(1024 * 1024 + 7));
    enc[HEADER_LEN + 5 * CHUNK_WIRE + 100] ^= 1;
    await expect(decrypt(enc)).rejects.toThrow(new BackupError('the file is damaged'));
  });

  it('cut at a chunk boundary', async () => {
    const enc = await encrypt(randomBytes(1024 * 1024 + 7));
    await expect(decrypt(enc.subarray(0, HEADER_LEN + 16 * CHUNK_WIRE))).rejects.toThrow(new BackupError('the file is incomplete'));
  });

  it('cut inside a chunk and inside the header', async () => {
    const enc = await encrypt(randomBytes(100));
    await expect(decrypt(enc.subarray(0, enc.length - 3))).rejects.toThrow('the file is incomplete');
    await expect(decrypt(enc.subarray(0, 20))).rejects.toThrow('the file is incomplete');
    await expect(decrypt(Buffer.alloc(0))).rejects.toThrow('the file is incomplete');
  });

  it('bytes after the final chunk', async () => {
    const enc = await encrypt(randomBytes(100));
    await expect(decrypt(Buffer.concat([enc, Buffer.from([0])]))).rejects.toThrow('the file is damaged');
  });

  it('a chunk declaring more than 64 KiB', async () => {
    const enc = await encrypt(randomBytes(100));
    enc.writeUInt32BE(65537, HEADER_LEN);
    await expect(decrypt(enc)).rejects.toThrow(new BackupError('the file is damaged'));
  });

  it('a newer format, and not a backup', async () => {
    const enc = await encrypt(randomBytes(10));
    enc[8] = 2;
    await expect(decrypt(enc)).rejects.toThrow('update GA first');
    await expect(decrypt(randomBytes(200))).rejects.toThrow(new BackupError('not a GA backup file'));
    await expect(decrypt(Buffer.from('GAB'))).rejects.toThrow('the file is incomplete');
    await expect(decrypt(Buffer.from('xyz'))).rejects.toThrow('not a GA backup file');
  });
});
