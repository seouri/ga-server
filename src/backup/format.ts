import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { Transform } from 'node:stream';
import { promisify } from 'node:util';
import { GaError } from '../config.ts';

export class BackupError extends GaError {}

export const BACKUP_FORMAT = 1;

const MAGIC = Buffer.from('GABACKUP');
const CHUNK = 64 * 1024;
const FIXED = 37; // magic 8, format, log2(N), r, p, salt 16, nonce prefix 8, version length
const TAG = 16;
const damaged = () => new BackupError('the file is damaged');
const incomplete = () => new BackupError('the file is incomplete');

const scryptAsync = promisify(scrypt) as (p: string, s: Buffer, n: number, o: object) => Promise<Buffer>;
// Async, so the 32 MiB derivation does not block the event loop.
const deriveKey = (passphrase: string, salt: Buffer) =>
  scryptAsync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const nonce = (prefix: Buffer, index: number) => Buffer.concat([prefix, u32(index)]);
const aad = (index: number, final: boolean, header: Buffer) =>
  Buffer.concat([u32(index), Buffer.from([final ? 1 : 0]), ...(index === 0 ? [header] : [])]);

export function encryptStream(passphrase: string, gaVersion: string): Transform {
  const version = Buffer.from(gaVersion, 'utf8');
  if (version.length > 255) throw new BackupError('the GA version is too long');
  const salt = randomBytes(16);
  const prefix = randomBytes(8);
  const header = Buffer.concat([MAGIC, Buffer.from([BACKUP_FORMAT, 15, 8, 1]), salt, prefix, Buffer.from([version.length]), version]);
  const keyPromise = deriveKey(passphrase, salt);
  let pending: Buffer = Buffer.alloc(0);
  let index = 0;
  let started = false;

  const seal = (key: Buffer, data: Buffer, final: boolean) => {
    const cipher = createCipheriv('aes-256-gcm', key, nonce(prefix, index), { authTagLength: TAG });
    cipher.setAAD(aad(index, final, header));
    const body = Buffer.concat([cipher.update(data), cipher.final()]);
    index++;
    return Buffer.concat([u32(body.length), cipher.getAuthTag(), body]);
  };
  const start = async (t: Transform) => {
    const key = await keyPromise;
    if (!started) {
      started = true;
      t.push(header);
    }
    return key;
  };

  return new Transform({
    async transform(chunk: Buffer, _enc, cb) {
      try {
        const key = await start(this);
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= CHUNK) {
          this.push(seal(key, pending.subarray(0, CHUNK), false));
          pending = pending.subarray(CHUNK);
        }
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
    async flush(cb) {
      try {
        const key = await start(this);
        this.push(seal(key, pending, true)); // the final chunk, possibly empty, is what proves the file is whole
        pending = Buffer.alloc(0);
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
  });
}

export function decryptStream(passphrase: string): Transform {
  let buf: Buffer = Buffer.alloc(0);
  let header: Buffer | undefined;
  let key: Buffer | undefined;
  let prefix: Buffer = Buffer.alloc(0);
  let index = 0;
  let finalSeen = false;

  const open = (data: Buffer, tag: Buffer, final: boolean) => {
    const d = createDecipheriv('aes-256-gcm', key!, nonce(prefix, index), { authTagLength: TAG });
    d.setAAD(aad(index, final, header!));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]);
  };

  const parseHeader = async (t: Transform) => {
    if (buf.length >= 9) {
      if (!buf.subarray(0, 8).equals(MAGIC) || buf[8] === 0) throw new BackupError('not a GA backup file');
      if (buf[8] > BACKUP_FORMAT) throw new BackupError('this backup was made by a newer GA: update GA first');
    }
    if (buf.length < FIXED || buf.length < FIXED + buf[36]) return;
    const len = FIXED + buf[36];
    if (buf[9] !== 15 || buf[10] !== 8 || buf[11] !== 1) throw damaged();
    header = Buffer.from(buf.subarray(0, len));
    prefix = header.subarray(28, 36);
    buf = buf.subarray(len);
    key = await deriveKey(passphrase, header.subarray(12, 28));
    t.emit('header', { format: header[8], gaVersion: header.subarray(FIXED).toString('utf8') });
  };

  const parseChunks = (t: Transform) => {
    for (;;) {
      if (finalSeen && buf.length > 0) throw damaged();
      if (buf.length < 4 + TAG) return;
      const len = buf.readUInt32BE(0);
      if (len > CHUNK) throw damaged();
      if (buf.length < 4 + TAG + len) return;
      const tag = buf.subarray(4, 4 + TAG);
      const body = buf.subarray(4 + TAG, 4 + TAG + len);
      // The final flag is authenticated but not stored: try a middle chunk first, then the last.
      let plain: Buffer;
      try {
        plain = open(body, tag, false);
      } catch {
        try {
          plain = open(body, tag, true);
          finalSeen = true;
        } catch {
          throw index === 0 ? new BackupError('wrong passphrase, or the file is damaged') : damaged();
        }
      }
      index++;
      buf = buf.subarray(4 + TAG + len);
      if (plain.length) t.push(plain);
    }
  };

  return new Transform({
    async transform(chunk: Buffer, _enc, cb) {
      try {
        buf = Buffer.concat([buf, chunk]);
        if (!key) await parseHeader(this);
        if (key) parseChunks(this);
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
    flush(cb) {
      if (!key) {
        const n = Math.min(buf.length, MAGIC.length);
        return cb(buf.subarray(0, n).equals(MAGIC.subarray(0, n)) ? incomplete() : new BackupError('not a GA backup file'));
      }
      cb(finalSeen && buf.length === 0 ? null : finalSeen ? damaged() : incomplete());
    },
  });
}
