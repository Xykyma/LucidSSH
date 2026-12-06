import { EventEmitter } from 'node:events';
import { format } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';

const foreignText = 'SYNTHETIC_FOREIGN_CLIPBOARD';
const previousValue = 'SYNTHETIC_PREVIOUS_CLIPBOARD';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([
  ['native Paste mismatch', /Native menu pastes .*#conn-address/],
  ['renderer exception', /Read pasted value .*#conn-address/],
  ['unreadable text snapshot', /Clipboard could not be saved/],
  ['restoration skipped by OS', /Failed to restore clipboard/],
  ['restoration of U+FEFF', /Native menu pastes .*#conn-address/]
])('fails without logging Clipboard data: %s', async (scenario, diagnostic) => {
  vi.useFakeTimers();
  vi.stubEnv('LOCALAPPDATA', 'unused');
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const app = Object.assign(new EventEmitter(), {
    setPath: vi.fn(),
    setAppPath: vi.fn(),
    exit: vi.fn()
  });
  let owner = 0;
  const hasText = scenario !== 'renderer exception';
  const containsBom = scenario === 'restoration of U+FEFF';
  const shouldRestore = containsBom || scenario === 'restoration skipped by OS';
  const snapshot = scenario === 'unreadable text snapshot' ? '' : containsBom ? '\uFEFF' : previousValue;
  const clipboardItems = hasText ? [{
    types: ['text/plain'],
    getType: () => new Blob([snapshot])
  }] : [];
  const clipboard = {
    read: vi.fn().mockResolvedValue(clipboardItems),
    readText: vi.fn().mockResolvedValue(containsBom ? snapshot : foreignText),
    writeText: vi.fn(() => { owner = process.pid; }),
    write: vi.fn(),
    clear: vi.fn()
  };
  class Menu {
    items = [{ role: 'paste', enabled: true }];
    popup() {}
    closePopup() {}
  }
  const webContents = Object.assign(new EventEmitter(), {
    executeJavaScript: vi.fn(async (expression: string) => {
      if (expression === 'document.activeElement.id') return 'conn-address';
      if (expression.includes('input.getBoundingClientRect()')) return { x: 1, y: 1 };
      if (expression.includes('start: i.selectionStart')) {
        return { value: previousValue, start: 0, end: 0, password: false };
      }
      if (expression === 'document.getElementById("conn-address").value') {
        if (scenario === 'renderer exception') {
          throw new Error(previousValue, { cause: new Error(foreignText) });
        }
        return foreignText;
      }
      if (expression === 'document.body.innerText') return foreignText;
      return true;
    }),
    sendInputEvent: vi.fn(({ type }: { type: string }) => {
      if (type === 'mouseUp') new Menu().popup();
    })
  });
  vi.doMock('electron', () => ({ app, clipboard, Menu, ClipboardItem: class {} }));
  vi.doMock('node:fs', () => ({ mkdtempSync: () => 'unused', writeFileSync: vi.fn() }));
  vi.doMock('node:module', () => ({ createRequire: () => vi.fn() }));
  vi.doMock('node:child_process', () => ({
    execFile: (_file: string, args: string[], _options: object,
      callback: (error: null, result: { stdout: string }) => void) => {
      if (args.at(-1)?.includes('HostMenuMouse') && !shouldRestore) owner = 123456;
      callback(null, { stdout: JSON.stringify({ owner, sequence: 42, hasText, hasNonEmptyText: hasText }) });
    }
  }));
  await vi.importActual('./hostFormMenu.fixture.mjs');
  app.emit('browser-window-created', {}, { webContents, show: vi.fn(), focus: vi.fn() });
  webContents.emit('did-finish-load');
  await vi.advanceTimersByTimeAsync(1500);

  const stderr = errors.mock.calls.map(args => format(...args)).join('\n');
  expect(app.exit).toHaveBeenCalledWith(1);
  expect(stderr.includes(foreignText)).toBe(false);
  expect(stderr.includes(previousValue)).toBe(false);
  expect(stderr.includes('example.test')).toBe(false);
  expect(stderr).toMatch(diagnostic);
  expect(clipboard.writeText).toHaveBeenCalledTimes(scenario === 'unreadable text snapshot' ? 0 : 1);
  expect(clipboard.write).toHaveBeenCalledTimes(shouldRestore ? 1 : 0);
  expect(clipboard.clear).not.toHaveBeenCalled();
  if (containsBom) {
    expect(clipboard.readText).toHaveBeenCalledOnce();
    expect(stderr).not.toContain('Failed to restore clipboard');
  }
});
