import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright-core';

const MEDIA_ARGS = [
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
];

// System Chrome 157 on this host gathers no ICE candidates (host/loopback
// gathering ends with only the null candidate), so local call acceptance uses
// Playwright's bundled headless shell, which does gather them. CHROME_PATH wins
// when the caller has a browser that supports WebRTC.
export function chromeExecutable(): string {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = join(process.cwd(), 'node_modules', '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    const entries = readdirSync(cache);
    for (const dir of entries.filter(name => name.startsWith('chromium_headless_shell-'))) {
      const candidate = join(cache, dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (existsSync(candidate)) return candidate;
    }
    for (const dir of entries.filter(name => name.startsWith('chromium-'))) {
      for (const relative of [['chrome-linux64', 'chrome'], ['chrome-linux', 'chrome']]) {
        const candidate = join(cache, dir, ...relative);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return '/usr/bin/google-chrome';
}

export function launch(options: { media?: boolean } = {}): Promise<Browser> {
  return chromium.launch({
    executablePath: chromeExecutable(),
    headless: true,
    args: ['--no-sandbox', ...(options.media ? MEDIA_ARGS : [])],
  });
}
