import { expect, test } from "bun:test";
import { rename } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { configPair, statePair } from "../src/core/env-secrets/folders.ts";

// The folder move runs on the first call of a client on the default state folder. A test that
// reached it with this account's own home would move this machine's folders, so the preload
// (support/enrolment.ts) refuses any move, link, creation or removal of them in a test process.
// The source never exists: were the guard missing, the rename would fail on it and change nothing.

const home = userInfo().homedir;

for (const path of [
  statePair(home).before,
  statePair(home).now,
  configPair(home).before,
  configPair(home).now,
])
  test(`a test process cannot move anything to ${path.slice(home.length)}`, async () => {
    const refused = await (async () => rename(join(home, ".no-such-source"), path))().catch(
      (error: unknown) => error,
    );

    expect(String(refused)).toContain("this account's own folder");
  });
