import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { delimiter, isAbsolute, join, relative } from "path";
import { devices } from "@playwright/test";
import { buildOverrideConfig, captureVisual } from "./visual";

describe("buildOverrideConfig", () => {
  let dir: string;

  beforeEach(async () => {
    // Inside the repo so the generated file can resolve @playwright/test
    dir = await mkdtemp(join(import.meta.dir, ".visual-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function load(source: string): Promise<any> {
    const file = join(dir, "override.config.ts");
    await writeFile(file, source);
    return (await import(file)).default;
  }

  async function writeBase(config: object): Promise<void> {
    await writeFile(join(dir, "playwright.config.ts"), `export default ${JSON.stringify(config)};`);
  }

  test("applies viewport without a base config", async () => {
    const config = await load(buildOverrideConfig({ viewport: { width: 390, height: 844 } }));
    expect(config).toEqual({ use: { viewport: { width: 390, height: 844 } } });
  });

  test("keeps base settings and overrides every project", async () => {
    const old = { width: 1280, height: 720 };
    await writeBase({
      timeout: 1234,
      use: { video: "on", viewport: old },
      projects: [{ name: "a", use: { viewport: old, locale: "fr" } }, { name: "b" }],
    });
    const viewport = { width: 390, height: 844 };
    const config = await load(buildOverrideConfig({ viewport }, "playwright.config.ts"));
    expect(config).toEqual({
      timeout: 1234,
      use: { video: "on", viewport },
      projects: [
        { name: "a", use: { viewport, locale: "fr" } },
        { name: "b", use: { viewport } },
      ],
    });
  });

  test("applies the device descriptor but keeps the configured browser", async () => {
    await writeBase({ use: { video: "on", browserName: "chromium" } });
    const config = await load(buildOverrideConfig({ device: "iPhone 14" }, "playwright.config.ts"));
    const { defaultBrowserType, ...iphone } = devices["iPhone 14"];
    expect(defaultBrowserType).toBe("webkit");
    expect(config.use).toEqual({ video: "on", browserName: "chromium", ...iphone });
  });

  test("rejects unknown devices by name", async () => {
    await expect(load(buildOverrideConfig({ device: "Nokia 3310" }))).rejects.toThrow(
      'Unknown Playwright device "Nokia 3310"',
    );
  });
});

describe("captureVisual", () => {
  let dir: string;
  const originalPath = process.env.PATH;

  // Stands in for npx: records its arguments and the config it was given, then
  // leaves a video where Playwright would.
  const FAKE_NPX = `#!/bin/sh
printf '%s\\n' "$@" > "$(dirname "$0")/args"
while [ $# -gt 0 ]; do
  case "$1" in
    --config) cp "$2" "$(dirname "$0")/config" ;;
    --output) echo video > "$2/video.webm" ;;
  esac
  shift
done
`;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "proof-visual-test-"));
    await mkdir(join(dir, "bin"));
    await mkdir(join(dir, "tests"));
    await mkdir(join(dir, "run"));
    await writeFile(join(dir, "bin/npx"), FAKE_NPX);
    await chmod(join(dir, "bin/npx"), 0o755);
    await writeFile(join(dir, "tests/playwright.config.ts"), "export default {};");
    process.env.PATH = join(dir, "bin") + delimiter + originalPath;
  });

  afterEach(async () => {
    process.env.PATH = originalPath;
    await rm(dir, { recursive: true, force: true });
  });

  async function capture(config: { viewport?: { width: number; height: number } }): Promise<string[]> {
    const testFile = relative(process.cwd(), join(dir, "tests/a.spec.ts"));
    await captureVisual({ testFile }, join(dir, "run"), "browser", config);
    return (await readFile(join(dir, "bin/args"), "utf-8")).trim().split("\n");
  }

  test("passes an absolute config path when the test file is relative", async () => {
    const args = await capture({});
    const config = args[args.indexOf("--config") + 1];
    expect(isAbsolute(config)).toBe(true);
    expect(config).toEndWith("/tests/playwright.config.ts");
  });

  test("applies the viewport through a temporary config and removes it", async () => {
    const args = await capture({ viewport: { width: 390, height: 844 } });
    expect(args).not.toContain("--use");
    expect(await readFile(join(dir, "bin/config"), "utf-8")).toContain('"width":390');
    expect(await readdir(join(dir, "tests"))).toEqual(["playwright.config.ts"]);
  });
});
