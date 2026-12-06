// Run in real Electron after npm run build, with an empty or plain-text clipboard.
// Do not use the clipboard in other applications during the fixture.
/* global process, console, setTimeout, clearTimeout */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify, TextDecoder } from 'node:util';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { app, ClipboardItem, Menu, clipboard } from 'electron';

const require = createRequire(import.meta.url);

// Only fixture-authored diagnostics may cross the logging boundary.
class FixtureFailure extends Error {}
const check = (condition, message) => {
  if (!condition) throw new FixtureFailure(message);
};

const profile = mkdtempSync(join(process.env.LOCALAPPDATA, 'Temp', 'opencode', 'lucidssh-host-menu-'));
app.setPath('userData', profile);
app.setAppPath(resolve('.'));
writeFileSync(join(profile, 'config.json'), JSON.stringify({ language: 'en' }));
const menus = [];
const popup = Menu.prototype.popup;
Menu.prototype.popup = function (options) {
  menus.push(this);
  return popup.call(this, options);
};
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const clickNativeMenuItem = (label) => promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', `
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $items = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ProcessIdProperty, ${process.pid})))
  $item = $items | Where-Object { $_.Current.Name -eq '${label}' }
  if (-not $item) { throw 'Native menu item missing' }
  Add-Type @'
  using System;
  using System.Runtime.InteropServices;
  public static class HostMenuMouse {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  }
'@
  $rect = $item.Current.BoundingRectangle
  [void][HostMenuMouse]::SetCursorPos([int]($rect.X + $rect.Width / 2), [int]($rect.Y + $rect.Height / 2))
  [HostMenuMouse]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
  [HostMenuMouse]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
`], { timeout: 5000 });
const readClipboardState = async (inspectText = false) => {
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class HostMenuClipboard {
  [DllImport("user32.dll", SetLastError = true)] static extern bool OpenClipboard(IntPtr window);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll", SetLastError = true)] static extern uint EnumClipboardFormats(uint format);
  [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetClipboardData(uint format);
  [DllImport("kernel32.dll")] static extern void SetLastError(uint error);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GlobalLock(IntPtr memory);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr memory);

  public static string Inspect(bool inspectText) {
    if (!OpenClipboard(IntPtr.Zero)) throw new Win32Exception();
    try {
      uint pid = 0;
      GetWindowThreadProcessId(GetClipboardOwner(), out pid);
      bool hasText = false;
      bool hasOtherFormats = false;
      uint format = 0;
      while (true) {
        SetLastError(0);
        format = EnumClipboardFormats(format);
        if (format == 0) {
          int error = Marshal.GetLastWin32Error();
          if (error != 0) throw new Win32Exception(error);
          break;
        }
        // CF_TEXT, CF_OEMTEXT, CF_UNICODETEXT and their locale metadata.
        if (format == 1 || format == 7 || format == 13) hasText = true;
        else if (format != 16) hasOtherFormats = true;
      }
      bool hasNonEmptyText = false;
      if (inspectText && hasText && !hasOtherFormats) {
        IntPtr memory = GetClipboardData(13); // CF_UNICODETEXT, synthesized by Windows if needed.
        if (memory == IntPtr.Zero) throw new Win32Exception();
        IntPtr text = GlobalLock(memory);
        if (text == IntPtr.Zero) throw new Win32Exception();
        try { hasNonEmptyText = Marshal.ReadInt16(text) != 0; }
        finally { GlobalUnlock(memory); }
      }
      return String.Format("{{\\"sequence\\":{0},\\"owner\\":{1},\\"hasText\\":{2},\\"hasOtherFormats\\":{3},\\"hasNonEmptyText\\":{4}}}",
        GetClipboardSequenceNumber(), pid, hasText ? "true" : "false", hasOtherFormats ? "true" : "false",
        hasNonEmptyText ? "true" : "false");
    } finally { CloseClipboard(); }
  }
}
'@
    [HostMenuClipboard]::Inspect($${inspectText})
  `], { timeout: 5000 });
  return JSON.parse(stdout);
};
let savedClipboard;
let finishing = false;
const finish = async (exitCode) => {
  if (finishing) return;
  finishing = true;
  clearTimeout(timeout);
  try {
    for (const menu of menus) menu.closePopup();
  } catch {
    console.error('Failed to close native menu');
    exitCode = 1;
  }
  try {
    if (savedClipboard && (await readClipboardState()).owner === process.pid) {
      if (savedClipboard.item) await clipboard.write([savedClipboard.item]);
      else clipboard.clear();
      const state = await readClipboardState();
      check(state.hasText === Boolean(savedClipboard.item) && !state.hasOtherFormats &&
        (!savedClipboard.item || await clipboard.readText() === savedClipboard.text),
      'Clipboard restoration did not take effect');
    }
  } catch {
    console.error('Failed to restore clipboard');
    exitCode = 1;
  }
  app.exit(exitCode);
};
const assertFixtureOwnsClipboard = async () => {
  check((await readClipboardState()).owner === process.pid, 'Clipboard changed outside the fixture');
};
const writeTestText = async (text) => {
  if (savedClipboard) {
    await assertFixtureOwnsClipboard();
  } else {
    const state = await readClipboardState(true);
    // Chromium's MIME list omits some native formats; check before touching the buffer.
    check(!state.hasOtherFormats, 'Use an empty or plain-text clipboard for this fixture');
    const items = await clipboard.read();
    const item = items.find(item => item.types.length > 0);
    const textBlob = item && await item.getType('text/plain');
    const snapshotText = textBlob
      ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(await textBlob.arrayBuffer())
      : '';
    check(state.hasText === Boolean(textBlob) && state.hasNonEmptyText === Boolean(snapshotText) &&
      (await readClipboardState()).sequence === state.sequence,
      'Clipboard could not be saved or changed while being read');
    check(!finishing, 'Fixture is finishing');
    savedClipboard = { item: textBlob && new ClipboardItem({ 'text/plain': textBlob }), text: snapshotText };
  }
  check(!finishing, 'Fixture is finishing');
  await clipboard.writeText(text);
};
const timeout = setTimeout(() => {
  console.error('Fixture timed out');
  void finish(1);
}, 30000);
timeout.unref();

app.on('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    let exitCode = 1;
    let step = 'Open add-host form';
    try {
      const js = (expression) => {
        check(!finishing, 'Fixture is finishing');
        return win.webContents.executeJavaScript(expression, true);
      };
      for (let n = 0; n < 100; n++) {
        if (await js(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Add first server')`)) break;
        await delay(50);
      }
      await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Add first server').click()`);
      await delay(500);
      win.show();
      win.focus();
      const paste = async (id, text, select = false, caret) => {
        step = `Prepare Clipboard for #${id}`;
        await writeTestText(text);
        step = `Open native Paste menu in #${id}`;
        const point = await js(`(() => {
          const input = document.getElementById(${JSON.stringify(id)});
          input.scrollIntoView({ block: 'center' });
          input.focus();
          ${select ? 'input.select();' : ''}
          ${caret !== undefined ? `input.setSelectionRange(${caret}, ${caret});` : ''}
          const r = input.getBoundingClientRect();
          let x = r.x + r.width / 2;
          ${caret !== undefined ? `
            const style = getComputedStyle(input);
            const context = document.createElement('canvas').getContext('2d');
            context.font = style.font;
            x = r.x + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft)
              + context.measureText(input.value.slice(0, ${caret})).width - input.scrollLeft;
          ` : ''}
          return { x: Math.round(x), y: Math.round(r.y + r.height / 2) };
        })()`);
        const count = menus.length;
        win.webContents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, ...point });
        win.webContents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, ...point });
        await delay(300);
        check((await js('document.activeElement.id')) === id, `Right-click must focus #${id}`);
        check(menus.length === count + 1, `Right-click in #${id} must open a context menu`);
        const menu = menus.at(-1);
        check(menu.items.some(item => item.role === 'paste' && item.enabled), 'Native Paste is enabled');
        const before = await js(`(() => {
          const i = document.activeElement;
          return { value: i.value, start: i.selectionStart, end: i.selectionEnd, password: i.type === 'password' };
        })()`);
        if (select) check(before.end > before.start, 'Right-click preserves selection');
        if (caret !== undefined) check(before.start === caret, 'Right-click preserves the cursor');
        const copyEnabled = menu.items.find(item => item.role === 'copy')?.enabled;
        if (before.password) check(copyEnabled === false, 'Native Copy is disabled for password fields');
        if (select && !before.password) check(copyEnabled === true, 'Native Copy is enabled for selected text');
        step = `Click native Paste in #${id}`;
        await clickNativeMenuItem('Paste Ctrl+V');
        await delay(100);
        const expected = before.value.slice(0, before.start) + text + before.value.slice(before.end);
        step = `Read pasted value in #${id}`;
        const actual = await js(`document.getElementById(${JSON.stringify(id)}).value`);
        check(actual === (id === 'conn-port' ? expected.replace(/[^0-9]/g, '').slice(0, 5) : expected),
          `Native menu pastes at the cursor/selection in #${id}`);
        console.log(`PASS: ${id}, selection=${select}, password=${before.password}`);
      };
      await paste('conn-address', 'example.test');
      await paste('conn-address', 'replaced.test', true);
      await paste('conn-address', 'X', false, 3);
      await paste('conn-name', 'menu-test');
      await paste('conn-username', 'tester');
      await paste('conn-port', '2x2', true);
      await paste('conn-secret', 'fixture-only');
      const copy = async (id) => {
        step = `Open native Copy menu in #${id}`;
        await js(`(() => {
          const input = document.getElementById(${JSON.stringify(id)});
          input.focus();
          input.select();
        })()`);
        await js(`window.lucidSSH.showHostFormMenu(true)`);
        step = `Click native Copy in #${id}`;
        await assertFixtureOwnsClipboard();
        await clickNativeMenuItem('Copy Ctrl+C');
        await delay(100);
      };
      await copy('conn-username');
      step = 'Read Clipboard after native Copy';
      check(await clipboard.readText() === 'tester', 'Native Copy copies selected text');
      // A forged UI hint must not let the native Copy role expose a password.
      step = 'Prepare Clipboard for password Copy check';
      await writeTestText('copy-guard-sentinel');
      await copy('conn-secret');
      step = 'Read Clipboard after password Copy attempt';
      check(await clipboard.readText() === 'copy-guard-sentinel', 'Chromium rejects copying a password even with a forged canCopy hint');
      step = 'Open SSH key tab';
      await js(`[...document.querySelectorAll('[role="tab"]')].at(-1).click()`);
      await paste('conn-keypath', 'C:\\fixture-key');
      await paste('conn-passphrase', 'fixture-only', true);
      await paste('conn-jumphost', 'search');
      step = 'Create test host and open edit form';
      await js(`window.lucidSSH.createHost({
        name: 'edit-test', address: 'edit.test', port: 22, username: 'tester',
        authMethod: 'password', guardEnabled: true, historyEnabled: true
      })`);
      const loaded = once(win.webContents, 'did-finish-load');
      win.webContents.reload();
      await loaded;
      for (let n = 0; n < 100; n++) {
        if (await js(`!!document.querySelector('button[title="Edit"]')`)) break;
        await delay(50);
      }
      await js(`document.querySelector('button[title="Edit"]').click()`);
      await delay(300);
      await paste('conn-address', 'edited.test', true);
      step = 'Save and verify edited host';
      await js(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Save').click()`);
      await delay(200);
      check(await js(`(async () => (await window.lucidSSH.listHosts())[0].address)()`) === 'edited.test',
        'Native paste updates React state and is saved when editing');
      step = 'Check native menu on non-editable targets';
      await js(`document.querySelector('button[title="Edit"]').click()`);
      await delay(300);
      // A normal edit menu must not appear on the dialog background.
      const count = menus.length;
      const point = await js(`(() => { const r = document.querySelector('[data-host-form]').getBoundingClientRect(); return { x: Math.round(r.x + 10), y: 10 }; })()`);
      win.webContents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, ...point });
      win.webContents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, ...point });
      await delay(100);
      check(menus.length === count, 'No edit menu outside an editable host input');
      for (const property of ['readOnly', 'disabled']) {
        const point = await js(`(() => {
          const i = document.querySelector('#conn-address');
          i.${property} = true;
          const r = i.getBoundingClientRect();
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`);
        win.webContents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, ...point });
        win.webContents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, ...point });
        await delay(100);
        check(menus.length === count, `No edit menu for ${property} input`);
        await js(`document.querySelector('#conn-address').${property} = false`);
      }
      step = 'Check Russian native menu labels';
      await js(`window.lucidSSH.i18nSetLanguage('ru')`);
      const ruPoint = await js(`(() => {
        const i = document.querySelector('#conn-address'); i.focus();
        const r = i.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`);
      win.webContents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, ...ruPoint });
      win.webContents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, ...ruPoint });
      await delay(100);
      const labels = menus.at(-1)?.items.map(item => item.label);
      check(labels?.length === 2 && labels[0] === 'Копировать' && labels[1] === 'Вставить',
        'Native menu uses the Russian Copy and Paste labels');
      console.log('PASS: host field right-click opens a context menu');
      exitCode = 0;
    } catch (error) {
      console.error(error instanceof FixtureFailure ? error.message : `Fixture failed during: ${step}`);
    } finally {
      await finish(exitCode);
    }
  });
});
require(resolve('out/main/index.js'));
