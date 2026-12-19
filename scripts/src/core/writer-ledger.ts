import { Database, SQLiteError } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// Keep admission outside the owned tree: creation and withdrawal are writes too.
export const ledgerPath = (dir: string): string => join(dirname(dirname(dir)), "writers.sqlite");
const key = (dir: string) => join(basename(dirname(dir)), basename(dir));
export class StaleObservation extends Error {}
type Holder = { readonly token: string; readonly pid: number; readonly start: string | null };
const readWith = <T>(
  path: string,
  mode: "readonly" | "readwrite",
  empty: T,
  read: (db: Database) => T,
) => {
  const db = new Database(path, mode === "readonly" ? { readonly: true } : { readwrite: true });
  try {
    db.exec("PRAGMA busy_timeout=10000");
    return db.query("SELECT 1 FROM sqlite_master WHERE name='holders'").get() ? read(db) : empty;
  } finally {
    db.close();
  }
};
// A writer killed inside its transaction leaves a hot rollback journal, which only a connection
// that may write can roll back: a read-only one answers SQLITE_READONLY_ROLLBACK for as long as
// the journal stays. That read is made once more read-write, so SQLite rolls the journal back
// (the killed writer's change never happened) and every reader after it reads the ledger again.
const readLedger = <T>(dir: string, empty: T, read: (db: Database) => T): T => {
  const path = ledgerPath(dir);
  if (!existsSync(path)) return empty;
  try {
    return readWith(path, "readonly", empty, read);
  } catch (error) {
    if (!(error instanceof SQLiteError) || error.code !== "SQLITE_READONLY_ROLLBACK") throw error;
    return readWith(path, "readwrite", empty, read);
  }
};
const epoch = (db: Database, dir: string): number =>
  db.query<{ seq: number }, [string]>("SELECT seq FROM epochs WHERE dir=?").get(key(dir))?.seq ?? 0;
export const sequence = (dir: string): number => readLedger(dir, 0, (db) => epoch(db, dir));
// A mutable selector has no directory until its records have been read. Capture the
// candidate epochs in one statement before that read, then validate the selected one.
export const threadEpochs = (state: string) =>
  readLedger(
    join(state, "threads", "_"),
    new Map<string, number>(),
    (db) =>
      new Map(
        db
          .query<{ dir: string; seq: number }, []>(
            "SELECT dir,seq FROM epochs WHERE dir LIKE 'threads/%'",
          )
          .all()
          .map((row) => [basename(row.dir), row.seq]),
      ),
  );
export const holders = (dir: string): Holder[] =>
  readLedger(dir, [], (db) =>
    db.query<Holder, [string]>("SELECT token,pid,start FROM holders WHERE dir=?").all(key(dir)),
  );
const bump = (db: Database, dir: string) =>
  db.query("INSERT INTO epochs VALUES(?,1) ON CONFLICT(dir) DO UPDATE SET seq=seq+1").run(key(dir));
// A crash cannot execute leave(). The first reader to prove that owner gone records
// the missing release, invalidating snapshots taken before its last publication.
export const retire = (dir: string, token: string) => {
  const path = ledgerPath(dir);
  if (!existsSync(path)) return;
  const db = new Database(path, { readwrite: true });
  try {
    db.exec("PRAGMA busy_timeout=10000");
    db.transaction(() => {
      if (db.query("DELETE FROM holders WHERE token=?").run(token).changes) bump(db, dir);
    }).immediate();
  } finally {
    db.close();
  }
};
export const enrol = (dir: string, token: string, expected?: number) => {
  const db = new Database(ledgerPath(dir), { create: true });
  try {
    db.exec("PRAGMA busy_timeout=10000");
    db.transaction(() => {
      db.exec(
        "CREATE TABLE IF NOT EXISTS epochs(dir TEXT PRIMARY KEY,seq INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS holders(dir TEXT,token TEXT PRIMARY KEY,pid INTEGER,start TEXT); CREATE INDEX IF NOT EXISTS held_dir ON holders(dir)",
      );
      if (expected !== undefined && epoch(db, dir) !== expected) throw new StaleObservation();
      db.query("INSERT INTO holders VALUES(?,?,?,?)").run(key(dir), token, process.pid, null);
      bump(db, dir);
    }).immediate();
  } catch (error) {
    db.close();
    throw error;
  }
  const leave = () => {
    try {
      db.transaction(() => {
        db.query("DELETE FROM holders WHERE token=?").run(token);
        bump(db, dir);
      }).immediate();
    } finally {
      db.close();
    }
  };
  return {
    leave,
    identify: (start: string) =>
      db.query("UPDATE holders SET start=? WHERE token=?").run(start, token),
  };
};
