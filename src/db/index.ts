// Picks the database from its URL: postgres://... is Postgres, anything else is a SQLite file.

import type { RawArchive } from "../raw.ts";
import { PostgresDb } from "./postgres.ts";
import { SqliteDb } from "./sqlite.ts";
import type { Db } from "./types.ts";

export * from "./types.ts";

const isPostgres = (url: string) => /^postgres(ql)?:\/\//.test(url);

/** Opens the database, creating or upgrading its tables as needed. */
export async function openDb(url: string, archive: RawArchive): Promise<Db> {
  if (isPostgres(url)) return PostgresDb.connect(url, archive);
  if (url.includes("://")) throw new Error("DATABASE_URL must be a postgres:// URL or a SQLite file path");
  return new SqliteDb(url, archive);
}

/** A name for the database that's safe to show publicly (no host, user or password). */
export function describeDb(url: string): string {
  return isPostgres(url) ? "Postgres" : url.replace(/^.*\//, "");
}
