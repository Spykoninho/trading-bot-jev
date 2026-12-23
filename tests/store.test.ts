import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { readJson, saveJson } from "../src/store.js";

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bot-store-"));
  file = join(dir, "nested", "state.json");
});

describe("saveJson", () => {
  it("creates the folder, replaces the file and leaves no temporary file behind", async () => {
    await saveJson(file, { a: 1 });
    await saveJson(file, { a: 2 });
    expect(await readJson(file)).toEqual({ a: 2 });
    expect(await readdir(join(dir, "nested"))).toEqual(["state.json"]);
  });

  it("keeps the previous file intact when the new content cannot be written", async () => {
    await saveJson(file, { a: 1 });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(saveJson(file, circular)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe('{"a":1}');
  });
});

describe("readJson", () => {
  it("tells a missing file from a damaged one", async () => {
    expect(await readJson(join(dir, "absent.json"))).toBeUndefined();
    const damaged = join(dir, "damaged.json");
    await writeFile(damaged, '{"a":');
    await expect(readJson(damaged)).rejects.toThrow(SyntaxError);
  });
});
