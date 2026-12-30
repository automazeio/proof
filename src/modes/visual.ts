import { randomUUID } from "crypto";
import { readdir, rm, copyFile, mkdir, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { join, dirname, resolve, extname, basename } from "path";
import { spawn } from "child_process";
import type { CaptureOptions, Recording } from "../types";
import { getVideoDuration } from "../duration";

const CURSOR_HIGHLIGHT_SCRIPT = `
  (function() {
    function init() {
      if (document.getElementById('__proof_cursor')) return;
      const cursor = document.createElement('div');
      cursor.id = '__proof_cursor';
      cursor.style.cssText = [
        'position: fixed',
        'width: 20px',
        'height: 20px',
        'border-radius: 50%',
        'background: rgba(255, 50, 50, 0.8)',
        'border: 2px solid rgba(255, 255, 255, 0.95)',
        'pointer-events: none',
        'z-index: 2147483647',
        'transform: translate(-50%, -50%)',
        'box-shadow: 0 0 8px rgba(255,50,50,0.4), 0 0 2px rgba(0,0,0,0.3)',
        'display: none',
        'transition: left 0.08s ease-out, top 0.08s ease-out',
      ].join(';');
      document.documentElement.appendChild(cursor);

      function showCursor(x, y) {
        cursor.style.left = x + 'px';
        cursor.style.top = y + 'px';
        cursor.style.display = 'block';
      }

      function spawnRipple(x, y) {
        const ripple = document.createElement('div');
        ripple.style.cssText = [
          'position: fixed',
          'pointer-events: none',
          'z-index: 2147483646',
          'border-radius: 50%',
          'border: 3px solid rgba(255, 50, 50, 0.7)',
          'width: 10px',
          'height: 10px',
          'left: ' + x + 'px',
          'top: ' + y + 'px',
          'transform: translate(-50%, -50%) scale(1)',
          'opacity: 1',
          'transition: transform 0.5s ease-out, opacity 0.5s ease-out',
        ].join(';');
        document.documentElement.appendChild(ripple);
        requestAnimationFrame(() => {
          ripple.style.transform = 'translate(-50%, -50%) scale(5)';
          ripple.style.opacity = '0';
        });
        setTimeout(() => ripple.remove(), 600);
      }

      for (const evt of ['mousemove', 'pointermove']) {
        document.addEventListener(evt, (e) => showCursor(e.clientX, e.clientY), true);
        window.addEventListener(evt, (e) => showCursor(e.clientX, e.clientY), true);
      }
      for (const evt of ['mousedown', 'pointerdown', 'click']) {
        document.addEventListener(evt, (e) => {
          showCursor(e.clientX, e.clientY);
          spawnRipple(e.clientX, e.clientY);
        }, true);
        window.addEventListener(evt, (e) => {
          showCursor(e.clientX, e.clientY);
          spawnRipple(e.clientX, e.clientY);
        }, true);
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  })();
`;

export interface VisualCaptureConfig {
  viewport?: { width: number; height: number };
  device?: string;
}

/**
 * Source of a Playwright config that wraps the user's config (if any) and
 * applies a device or viewport on top. Playwright has no CLI flag for `use`
 * options, and project-level `use` beats top-level `use`, so the override is
 * applied to every project as well.
 *
 * `defaultBrowserType` is dropped from device descriptors so emulation runs in
 * the browser the user already configured (e.g. "iPhone 14" would otherwise
 * switch the run to WebKit).
 */
export function buildOverrideConfig(
  config: VisualCaptureConfig,
  baseConfigFile?: string,
): string {
  const lines: string[] = [];
  if (config.device) lines.push(`import { devices } from "@playwright/test";`);
  lines.push(
    baseConfigFile
      ? `import base from ${JSON.stringify(`./${baseConfigFile}`)};`
      : `const base = {};`,
  );

  if (config.device) {
    lines.push(
      `const name = ${JSON.stringify(config.device)};`,
      `if (!devices[name]) {`,
      `  const err = new Error("Unknown Playwright device " + JSON.stringify(name) + ". See https://playwright.dev/docs/emulation#devices");`,
      `  err.stack = err.message;`,
      `  throw err;`,
      `}`,
      `const { defaultBrowserType, ...override } = devices[name];`,
    );
  } else {
    lines.push(`const override = ${JSON.stringify({ viewport: config.viewport })};`);
  }

  lines.push(
    `const apply = (c) => ({ ...c, use: { ...c.use, ...override } });`,
    `const config = apply(base);`,
    `if (base.projects) config.projects = base.projects.map(apply);`,
    `export default config;`,
  );
  return lines.join("\n") + "\n";
}

export async function captureVisual(
  options: CaptureOptions & { testFile: string },
  runDir: string,
  filePrefix: string,
  config: VisualCaptureConfig,
): Promise<Recording> {
  const label = options.label ?? "recording";
  const testFile = options.testFile;
  const testDir = resolve(dirname(testFile));

  const configCandidates = [
    join(testDir, "playwright.config.ts"),
    join(testDir, "playwright.config.js"),
    join(testDir, "playwright.config.mjs"),
  ];
  const existingConfig = configCandidates.find((c) => existsSync(c));

  const testResultsDir = join(runDir, "pw-results");
  await mkdir(testResultsDir, { recursive: true });

  const testArgs = [
    "playwright", "test", testFile,
    "--reporter=list",
    "--output", testResultsDir,
  ];
  if (options.testName) {
    testArgs.push("-g", options.testName);
  }

  // Must sit next to the user's config: Playwright resolves testDir, snapshots,
  // webServer etc. relative to the config file. Removed after the run.
  let overrideConfig: string | undefined;
  if (config.device || config.viewport) {
    const ext = existingConfig ? extname(existingConfig) : ".ts";
    overrideConfig = join(testDir, `.proof-${randomUUID()}.config${ext}`);
    await writeFile(
      overrideConfig,
      buildOverrideConfig(config, existingConfig && basename(existingConfig)),
      "utf-8",
    );
  }

  const configFile = overrideConfig ?? existingConfig;
  if (configFile) {
    testArgs.push("--config", configFile);
  }

  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    PWDEBUG: "0",
    PLAYWRIGHT_VIDEO: "on",
  };

  let exitCode: number | null = null;
  let stderr = "";

  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn("npx", testArgs, {
        stdio: "pipe",
        env,
        cwd: testDir,
      });

      proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

      proc.on("close", (code) => {
        exitCode = code;
        resolve();
      });
      proc.on("error", (err) => {
        reject(new Error(`Failed to run Playwright: ${err.message}. Is @playwright/test installed?`));
      });
    });
  } finally {
    if (overrideConfig) await rm(overrideConfig, { force: true });
  }

  const videoFile = await findVideo(testResultsDir);

  if (!videoFile) {
    const hint = stderr.trim() ? `\nPlaywright output:\n${stderr.trim().split("\n").slice(-5).join("\n")}` : "";
    throw new Error(
      `No video file found after Playwright test run. Check that video: 'on' is set in playwright config.${hint}`,
    );
  }

  const ext = videoFile.endsWith(".webm") ? ".webm" : ".mp4";
  const finalPath = join(runDir, `${filePrefix}${ext}`);
  await copyFile(videoFile, finalPath);

  await rm(testResultsDir, { recursive: true, force: true });

  const duration = await getVideoDuration(finalPath);

  // A non-zero Playwright exit with a video present is a *recorded failure*,
  // not an error — return the Recording so the failing run is still captured.
  // `code === null` (signal-kill) is normalized to a non-zero code.
  const resolvedExitCode = exitCode ?? 1;

  return {
    path: finalPath,
    mode: "browser",
    duration,
    label,
    exitCode: resolvedExitCode,
  };
}

async function findVideo(resultsDir: string): Promise<string | null> {
  if (!existsSync(resultsDir)) return null;

  const entries = await readdir(resultsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() && (entry.name.endsWith(".webm") || entry.name.endsWith(".mp4"))) {
      return join(resultsDir, entry.name);
    }
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const subDir = join(resultsDir, entry.name);
    const files = await readdir(subDir);
    const video = files.find((f) => f.endsWith(".webm") || f.endsWith(".mp4"));
    if (video) return join(subDir, video);
  }
  return null;
}

export function getCursorHighlightScript(): string {
  return CURSOR_HIGHLIGHT_SCRIPT;
}
