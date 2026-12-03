// Headless CI check that `predev` (install-electron) prepared the Electron
// runtime (.scratch/electron-binary-installation). Must only read files:
// require('electron') or the Electron CLI would download the binary
// themselves and hide the regression this check exists to catch.
//
// Modes:
//   (no args)              base check: binary installed, versions match, ZIP cached
//   --record <file>        base check + snapshot the cached ZIPs (path → size:mtime)
//   --verify <file>        base check + assert the cached ZIPs are unchanged since
//                          --record, proving packaging reused the ZIP predev fetched
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const electronDir = path.join('node_modules', 'electron');

const pathTxtFile = path.join(electronDir, 'path.txt');
if (!fs.existsSync(pathTxtFile)) throw new Error(`${pathTxtFile} not found — predev did not run`);
const pathTxt = fs.readFileSync(pathTxtFile, 'utf8').trim();
if (!pathTxt) throw new Error('node_modules/electron/path.txt is empty — predev did not run');

const binary = path.join(electronDir, 'dist', pathTxt);
if (!fs.existsSync(binary)) throw new Error(`Electron binary missing: ${binary}`);

const distVersion = fs.readFileSync(path.join(electronDir, 'dist', 'version'), 'utf8').trim();
const pkgVersion = JSON.parse(fs.readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version;
if (distVersion !== pkgVersion) {
  throw new Error(`Electron version mismatch: dist=${distVersion}, package=${pkgVersion}`);
}

// electron-builder resolves the same @electron/get cache path, so the ZIP
// downloaded by predev must already be there for packaging to reuse.
// shortcut: default @electron/get cache locations only (Win/Linux x64 CI
// runners set no cache override), extend when a custom cache dir appears.
const cacheRoot =
  process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA, 'electron', 'Cache')
    : path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'electron');
const zips = Object.fromEntries(
  (fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot, { recursive: true }) : [])
    .map(String)
    .filter((f) => /electron-v.+\.zip$/.test(f))
    .map((f) => {
      const s = fs.statSync(path.join(cacheRoot, f));
      return [f, `${s.size}:${s.mtimeMs}`];
    })
);
if (Object.keys(zips).length === 0) throw new Error(`No Electron ZIP in cache ${cacheRoot} — packaging would re-download`);

const [mode, snapshotFile] = process.argv.slice(2);
if (mode === '--record') {
  fs.writeFileSync(snapshotFile, JSON.stringify(zips));
} else if (mode === '--verify') {
  const recorded = fs.readFileSync(snapshotFile, 'utf8');
  if (JSON.stringify(zips) !== recorded) {
    throw new Error(`Electron ZIP cache changed during packaging — the ZIP was re-downloaded:\nbefore: ${recorded}\nafter:  ${JSON.stringify(zips)}`);
  }
} else if (mode !== undefined) {
  throw new Error(`Unknown mode: ${mode}`);
}

console.log(`Electron binary OK: ${pathTxt} (${distVersion}); cached ZIP: ${Object.keys(zips).join(', ')}`);
