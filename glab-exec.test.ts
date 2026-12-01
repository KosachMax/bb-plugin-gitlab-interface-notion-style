import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { runBounded } from "./server";

describe("runBounded", () => {
  it("settles at its timeout for a child that ignores SIGTERM", async () => {
    const start = Date.now();
    // glab behaves this way when it waits on a locked keyring.
    const result = await runBounded("sh", ["-c", "trap '' TERM; while :; do sleep 1; done"], 1_000);
    expect(result.error).not.toBeNull();
    expect(Date.now() - start).toBeLessThan(4_000);
  }, 10_000);
});

describe("plugin load with a glab that ignores SIGTERM", () => {
  let dir = "";
  let oldPath: string | undefined;
  let harness: { dispose(): Promise<void> } | undefined;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "fake-glab-"));
    // The fake lives while its directory exists, so removing the directory ends it.
    writeFileSync(
      join(dir, "glab"),
      [
        "#!/bin/sh",
        'case "$1" in --version) echo "glab fake"; exit 0 ;; esac',
        "trap '' TERM",
        `while [ -d "${dir}" ]; do sleep 1; done`,
        "",
      ].join("\n"),
    );
    chmodSync(join(dir, "glab"), 0o755);
    oldPath = process.env.PATH;
    // Only the fake and the system dirs: a real glab from another PATH entry must never run.
    process.env.PATH = `${dir}:/usr/bin:/bin`;
  });

  afterAll(async () => {
    // Stop the sync loop, then drop the fake. A restart that lands in the next
    // second still finds no glab on the restricted PATH.
    await harness?.dispose();
    rmSync(dir, { recursive: true, force: true });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    process.env.PATH = oldPath;
  });

  it("finishes loading inside bb's 30 s budget", async () => {
    const fake = createFakePluginHost({ pluginId: "gitlab-hang" });
    harness = fake.harness;
    const { bb } = fake;
    const loaded = plugin(bb).then(() => "loaded" as const);
    const outcome = await Promise.race([
      loaded,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 20_000)),
    ]);
    expect(outcome).toBe("loaded");
  }, 30_000);
});
