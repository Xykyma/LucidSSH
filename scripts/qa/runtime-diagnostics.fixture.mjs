import { app, BrowserWindow } from 'electron'
import { setTimeout } from 'node:timers'
import { readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// Separate Electron app: no LucidSSH preload, profile, credentials or network.
const profile = app.commandLine.getSwitchValue('user-data-dir')
const control = app.commandLine.getSwitchValue('qa-control')
if (!isAbsolute(profile) || profile !== app.getPath('userData') ||
    !statSync(profile, { throwIfNoEntry: false })?.isDirectory() ||
    realpathSync.native(profile) !== profile || readdirSync(profile).length !== 0 ||
    !['renderer', 'main-throw', 'main-rejection'].includes(control)) {
  app.exit(2)
} else {
  void app.whenReady().then(async () => {
    console.log(JSON.stringify({
      control, electron: process.versions.electron, chrome: process.versions.chrome,
      modules: process.versions.modules, napi: process.versions.napi
    }))
    setTimeout(() => app.quit(), 1500)

    if (control === 'renderer') {
      const window = new BrowserWindow({
        show: false,
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
      })
      const page = join(profile, 'control.html')
      writeFileSync(page, `<!doctype html>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-pilot'">
        <script>console.error('QA_BLOCKED_SCRIPT_RAN')</script>
        <script nonce="pilot">
          setTimeout(() => { throw new Error('QA_RENDERER_THROW') }, 0)
          Promise.reject(new Error('QA_RENDERER_REJECTION'))
        </script>`, { flag: 'wx' })
      await window.loadFile(page)
    } else if (control === 'main-throw') {
      setTimeout(() => { throw new Error('QA_MAIN_THROW') }, 0)
    } else {
      void Promise.reject(new Error('QA_MAIN_REJECTION'))
    }
  })
}
