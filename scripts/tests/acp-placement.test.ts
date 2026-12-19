import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  type Stats,
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { place } from "../src/wire/acp/roots.ts";

const metadata: { lstat(path: string): Promise<Stats> } = fs;
let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "acp-placement-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a failed metadata read is not evidence that the entry is missing", async () => {
  const target = join(root, "absent");
  const error = Object.assign(new Error("read error"), { syscall: "lstat", code: "EIO" });
  const probe = spyOn(metadata, "lstat").mockRejectedValueOnce(error);
  try {
    expect(await place([root], target)).toEqual({
      kind: "refused",
      reason: "the path cannot be resolved (EIO)",
    });
  } finally {
    probe.mockRestore();
  }
});

test("an unexpected metadata exception reaches the caller unchanged", async () => {
  const error = new TypeError("bad metadata");
  const probe = spyOn(metadata, "lstat").mockRejectedValueOnce(error);
  try {
    await expect(place([root], join(root, "absent"))).rejects.toBe(error);
  } finally {
    probe.mockRestore();
  }
});

test("a file appearing after the missing lookup is not published as absent", async () => {
  const target = join(root, "new");
  const probe = spyOn(metadata, "lstat").mockImplementationOnce(async () => {
    writeFileSync(target, "created");
    return lstatSync(target);
  });
  try {
    expect(await place([root], target)).toEqual({
      kind: "refused",
      reason: "the path changed during resolution",
    });
  } finally {
    probe.mockRestore();
  }
  expect(await place([root], target)).toMatchObject({ kind: "inside", exists: true });
});

test("a missing tail and a dangling link remain distinct", async () => {
  const path = join(root, "missing", "child");
  expect(await place([root], path)).toMatchObject({ kind: "inside", exists: false, path });
  const link = join(root, "dangling");
  symlinkSync(path, link);
  expect(await place([root], link)).toEqual({
    kind: "refused",
    reason: "a symlink that leads nowhere",
  });
});
