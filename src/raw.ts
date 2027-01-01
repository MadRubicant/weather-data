// The raw API payload of every observation, in files outside the database. They're for
// debugging, and for extracting new fields from old data; nothing reads them in normal use.
//
//   <dir>/nws/2026-12-29.jsonl      one payload per line, for everything fetched that UTC day
//   <dir>/nws/2026-12-28.jsonl.gz   compressed once the day is over
//
// An observation row's fetched_at says which file has its payload; its station and time say
// which line. Payloads that NWS later revised stay in the file for the day we first got them.

import { createHash } from "node:crypto";
import {
  closeSync, createReadStream, createWriteStream, existsSync, fstatSync, fsyncSync,
  mkdirSync, openSync, readFileSync, readSync, writeSync,
} from "node:fs";
import { copyFile, open, readdir, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip, gunzipSync } from "node:zlib";

const HOUR = 3_600_000;
const NEWLINE = "\n".charCodeAt(0);

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Identifies a payload's content, to tell whether NWS has revised it. 8 bytes, as hex.
 * Ignores the order of keys, which means nothing, and which jsonb doesn't preserve.
 */
export const rawHash = (raw: unknown) =>
  createHash("sha256").update(JSON.stringify(raw, sortKeys)).digest("hex").slice(0, 16);

const sortKeys = (_key: string, value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value;

export class RawArchive {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = join(dir, "nws");
  }

  /**
   * Appends payloads to the file for the day they were fetched, and waits until they're on
   * disk. Synchronous so it can run inside a SQLite transaction.
   */
  append(payloads: unknown[], fetchedAt: Date) {
    if (payloads.length === 0) return;
    mkdirSync(this.#dir, { recursive: true });
    const fd = openSync(join(this.#dir, `${utcDay(fetchedAt)}.jsonl`), "a+");
    try {
      // If a crash cut the last line short, don't let it run into ours.
      const { size } = fstatSync(fd);
      const last = Buffer.alloc(1);
      const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== NEWLINE;
      const data = Buffer.from((torn ? "\n" : "") + payloads.map((p) => JSON.stringify(p) + "\n").join(""));
      for (let done = 0; done < data.length; ) done += writeSync(fd, data, done);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /** Every payload fetched on a day. Loads the whole day into memory. */
  readDay(fetchedAt: Date): unknown[] {
    const plain = join(this.#dir, `${utcDay(fetchedAt)}.jsonl`);
    const texts: string[] = [];
    if (existsSync(`${plain}.gz`)) texts.push(gunzipSync(readFileSync(`${plain}.gz`)).toString());
    if (existsSync(plain)) texts.push(readFileSync(plain, "utf8"));
    return texts.flatMap((text) => text.split("\n")).flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return []; // blank, or cut short by a crash
      }
    });
  }

  /** Compresses the files of days that are over. One that fails is logged, and retried next time. */
  async compressFinished(now = new Date()) {
    if (!existsSync(this.#dir)) return;
    // Wait an hour past midnight, in case another process is still writing to yesterday's file.
    const today = utcDay(new Date(now.getTime() - HOUR));
    for (const name of (await readdir(this.#dir)).sort()) {
      const day = /^(\d{4}-\d\d-\d\d)\.jsonl$/.exec(name)?.[1];
      if (!day || day >= today) continue;
      const plain = join(this.#dir, name), tmp = `${plain}.gz.tmp`;
      try {
        await this.#compress(plain, tmp);
      } catch (e) {
        console.error(`could not compress ${plain}: ${e instanceof Error ? e.message : e}`);
        await rm(tmp, { force: true }).catch(() => {});
      }
    }
  }

  async #compress(plain: string, tmp: string) {
    const gz = `${plain}.gz`;
    // Usually there's no .gz yet. If there is, add to it: gzip files can simply be joined.
    const hadGz = existsSync(gz);
    if (hadGz) await copyFile(gz, tmp);
    await pipeline(createReadStream(plain), createGzip(), createWriteStream(tmp, { flags: hadGz ? "a" : "w" }));

    // Only delete the original once the compressed copy is known to be good, and on disk.
    const expected = await digest(...(hadGz ? [gz] : []), plain);
    if ((await digest(tmp)) !== expected) throw new Error(`${tmp} doesn't match ${plain}`);
    const file = await open(tmp, "r+");
    await file.sync();
    await file.close();
    await rename(tmp, gz);
    await unlink(plain);
    console.log(`compressed ${gz}`);
  }
}

/** Hashes the files' contents, one after another, unzipping the compressed ones. */
async function digest(...paths: string[]): Promise<string> {
  const hash = createHash("sha256");
  for (const path of paths) {
    // pipeline closes the file whatever goes wrong, unlike pipe().
    const unzip = path.endsWith(".jsonl") ? new PassThrough() : createGunzip();
    await pipeline(createReadStream(path), unzip, async (chunks: AsyncIterable<Buffer>) => {
      for await (const chunk of chunks) hash.update(chunk);
    });
  }
  return hash.digest("hex");
}
