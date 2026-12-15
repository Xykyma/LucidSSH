import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { credentialPresence, removalDisposition } from './run-evidence.mjs'

const script = fileURLToPath(new URL('./run-evidence.mjs', import.meta.url))
const sha = '0123456789abcdef0123456789abcdef01234567'
const owner = 'synthetic-owner'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'LucidSSH QA '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'qa')
  const protectedRoot = join(dir, 'protected')
  mkdirSync(root)
  mkdirSync(protectedRoot)
  const run = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, 'init', root, owner, sha, protectedRoot], {
    encoding: 'utf8'
  }).trim()
  return { run, root, protectedRoot }
}

function command(operation, run, ...args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, operation, run, owner, ...args], {
    encoding: 'utf8'
  })
}

test('a change in a synthetic protected profile blocks the run and preserves hashes only', (t) => {
  const { run, protectedRoot } = fixture(t)
  const config = join(protectedRoot, 'config.json')
  writeFileSync(config, 'synthetic original')
  assert.equal(command('snapshot', run, 'before').status, 0)
  writeFileSync(config, 'synthetic replacement')
  const ready = command('snapshot', run, 'ready')
  assert.equal(ready.status, 1)
  const saved = readFileSync(join(run, 'evidence', 'protected-ready.json'), 'utf8')
  assert.match(saved, /"status": "BLOCKED"/)
  assert.match(saved, /"config.json"/)
  assert.doesNotMatch(saved, /synthetic (original|replacement)/)
})

test('protected snapshots include migration sidecars and Chromium state', (t) => {
  const { run, protectedRoot } = fixture(t)
  const sidecar = join(protectedRoot, 'history.db.backup-v4')
  writeFileSync(sidecar, 'old database')
  writeFileSync(join(protectedRoot, 'Local State'), 'synthetic Chromium state')
  assert.equal(command('snapshot', run, 'before').status, 0)
  writeFileSync(sidecar, 'different database')
  assert.equal(command('snapshot', run, 'ready').status, 1)
  const saved = readFileSync(join(run, 'evidence', 'protected-ready.json'), 'utf8')
  assert.match(saved, /"path": "history.db.backup-v4"/)
  assert.match(saved, /"path": "Local State"/)
})

test('cleanup requires the unchanged dry-run plan and can repeat a completed cleanup', (t) => {
  const { run, root, protectedRoot } = fixture(t)
  const cache = join(root, 'toolchain')
  mkdirSync(cache)
  writeFileSync(join(cache, 'node.zip'), 'cached data')
  const unknown = join(protectedRoot, 'unknown.txt')
  writeFileSync(unknown, 'unrelated')
  const owned = join(run, 'volatile', 'ssh', 'qa-fixture')
  writeFileSync(owned, 'first version')
  linkSync(owned, `${owned}-second-name`)

  assert.equal(command('apply', run).status, 1)
  const first = JSON.parse(command('dry-run', run).stdout)
  writeFileSync(owned, 'changed version')
  assert.equal(command('apply', run, first.sha256).status, 1)
  assert.equal(readFileSync(owned, 'utf8'), 'changed version')

  const second = JSON.parse(command('dry-run', run).stdout)
  const saved = JSON.parse(readFileSync(second.plan, 'utf8'))
  saved.entries = []
  writeFileSync(second.plan, JSON.stringify(saved))
  assert.equal(command('apply', run, second.sha256).status, 1)
  assert.equal(readFileSync(owned, 'utf8'), 'changed version')
  assert.equal(command('dry-run', run).status, 0)
  assert.equal(command('apply', run, second.sha256).status, 0)
  assert.equal(command('apply', run, second.sha256).status, 0)
  assert.equal(readFileSync(unknown, 'utf8'), 'unrelated')
  assert.equal(readFileSync(join(cache, 'node.zip'), 'utf8'), 'cached data')
  assert.doesNotThrow(() => readFileSync(join(run, 'resources.json')))
  assert.doesNotThrow(() => readFileSync(join(run, 'evidence', 'QA-report.md')))
  assert.throws(() => readFileSync(owned), { code: 'ENOENT' })
})

test('a redirected volatile directory cannot become a cleanup candidate', (t) => {
  const { run, protectedRoot } = fixture(t)
  const unrelated = join(protectedRoot, 'control.txt')
  writeFileSync(unrelated, 'keep')
  const volatile = join(run, 'volatile')
  rmSync(volatile, { recursive: true })
  symlinkSync(protectedRoot, volatile, process.platform === 'win32' ? 'junction' : 'dir')
  const dryRun = command('dry-run', run)
  assert.equal(dryRun.status, 1)
  assert.match(dryRun.stderr, /path-missing-or-redirected/)
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep')
})

test('approved cleanup removes a leftover Unix socket without following it', {
  skip: process.platform !== 'linux'
}, async (t) => {
  const { run, root } = fixture(t)
  const socket = join(root, 'sock')
  const leftover = join(run, 'volatile', 'leftover')
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve))
  renameSync(socket, leftover)
  await new Promise((resolve) => server.close(resolve))
  const plan = JSON.parse(command('dry-run', run).stdout)
  assert.ok(JSON.parse(readFileSync(plan.plan, 'utf8')).entries.some(({ type }) => type === 'socket'))
  assert.equal(command('apply', run, plan.sha256).status, 0)
})

test('only unambiguous exact-target Credential Manager metadata can prove absence', () => {
  const target = 'LucidSSH/231f1890-5520-4d8d-86b1-a781d22593b5/71885257-4f83-45a7-b71b-336c569f8e3f'
  const header = `Currently stored credentials for ${target}:`
  assert.equal(credentialPresence(target, `${header}\r\n\r\n* NONE *\r\n`), false)
  assert.equal(credentialPresence(target, `${header}\r\n\r\n    Target: LegacyGeneric:target=${target}\r\n`), true)
  assert.equal(credentialPresence(target, `${header}\r\n\r\n    Target: ${target}\r\n    Type: Generic\r\n`), true)
  assert.throws(() => credentialPresence(target, `${header}\n    Target: ${target}\n    Type: Domain Password\n`),
    /credential-metadata-ambiguous/)
  for (const ambiguous of ['* NONE *', 'Target:', 'Type:']) {
    assert.throws(() => credentialPresence(target, `${header}\n${ambiguous}\nTarget: ${target}\nType: Generic\n`),
      /credential-metadata-ambiguous/)
  }
  assert.throws(() => credentialPresence(target, `${header}\n    Target: LegacyGeneric:target=LucidSSH/1\n`),
    /credential-metadata-ambiguous/)
  assert.throws(() => credentialPresence(target, 'unexpected failure'), /credential-metadata-ambiguous/)
})

test('interrupted Portable save requires witnessed attribution before authorizing removal', () => {
  assert.throws(() => removalDisposition('prepare', true, false), /interrupted-credential-ownership-unconfirmed/)
  assert.equal(removalDisposition('prepare', true, true), 'interrupted-save')
  assert.equal(removalDisposition('prepare', false, false), 'absent')
  assert.throws(() => removalDisposition('prepare', false, true), /credential-presence-mismatch/)
  assert.throws(() => removalDisposition('created', true, true), /credential-presence-mismatch/)
  assert.equal(removalDisposition('created', true, false), 'created')
})

test('interrupted authorization refuses a different plan, target or startup before checking the store', {
  skip: process.platform !== 'win32'
}, (t) => {
  const { run } = fixture(t)
  const evidence = join(run, 'evidence')
  const portable = join(run, 'volatile', 'portable')
  const resourcesPath = join(run, 'resources.json')
  const resources = JSON.parse(readFileSync(resourcesPath, 'utf8'))
  const profileId = randomUUID()
  const credentialId = randomUUID()
  const started = '2026-01-01T10:00:00Z'
  writeFileSync(resourcesPath, JSON.stringify({ ...resources, launch: { portableProfileId: profileId, started } }))
  writeFileSync(join(portable, 'profile.id'), profileId)
  writeFileSync(join(evidence, 'launch.json'), JSON.stringify({ mode: 'portable', appDir: portable }))
  writeFileSync(join(evidence, 'protected-stopped.json'), JSON.stringify({ status: 'PASS' }))
  const db = new DatabaseSync(join(portable, 'hosts.db'))
  db.exec('CREATE TABLE hosts(id INTEGER, credential_id TEXT)')
  db.prepare('INSERT INTO hosts VALUES(1, ?)').run(credentialId)
  db.close()
  const authorize = (sha) => command('credential', run, 'authorize-removal', '1', sha, 'confirmed-interrupted-save')
  const receiptPath = join(run, 'owned-credential.json')
  const receipt = {
    hostId: '1', state: 'prepare', target: `LucidSSH/${profileId}/${randomUUID()}`,
    absentAt: '2026-01-01T10:01:00Z', portableStarted: '2026-01-01T09:00:00Z'
  }
  writeFileSync(receiptPath, JSON.stringify(receipt))
  const plan = JSON.parse(command('dry-run', run).stdout)
  assert.match(authorize('0'.repeat(64)).stderr, /cleanup-plan-changed/)
  assert.match(authorize(plan.sha256).stderr, /credential-receipt-mismatch/)
  writeFileSync(receiptPath, JSON.stringify({ ...receipt, target: `LucidSSH/${profileId}/${credentialId}` }))
  const exact = JSON.parse(command('dry-run', run).stdout)
  assert.match(authorize(exact.sha256).stderr, /interrupted-credential-absence-not-recorded/)
  assert.throws(() => readFileSync(join(evidence, 'credential-removal-approved.json')), { code: 'ENOENT' })
})

test('cleanup does not adopt a run created under the old credential protocol', (t) => {
  const { run } = fixture(t)
  const path = join(run, 'resources.json')
  const resources = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...resources, schema: 1 }))
  const result = command('dry-run', run)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /run-identity-mismatch/)
})

test('main process proof requires an empty host database', (t) => {
  const { run } = fixture(t)
  const evidence = join(run, 'evidence')
  const profile = join(run, 'volatile', 'profiles', 'Chromium profile')
  const executable = join(run, 'volatile', 'work', 'synthetic-executable')
  mkdirSync(profile)
  mkdirSync(join(run, 'launch.active'))
  writeFileSync(join(run, 'launch.active', 'smoke'), '')
  writeFileSync(executable, 'synthetic binary')
  const artifactHash = command('hash', executable).stdout.trim()
  assert.match(artifactHash, /^[a-f0-9]{64}$/)
  writeFileSync(join(evidence, 'launch.json'), JSON.stringify({
    mode: 'dev', executable, artifactHash, profile, appDir: profile, flag: `--user-data-dir=${profile}`
  }))
  writeFileSync(join(profile, 'Local State'), '{}')
  const dbPath = join(profile, 'hosts.db')
  const args = ['1', 'synthetic-start', executable, 'synthetic-scope', 'main', '2']
  writeFileSync(dbPath, '')
  assert.match(command('process', run, ...args).stderr, /invalid-hosts-db/)

  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE hosts(id INTEGER, credential_id TEXT); INSERT INTO hosts(id) VALUES (1)')
  db.close()

  const result = command('process', run, ...args)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /qa-profile-must-start-without-hosts/)
  assert.throws(() => readFileSync(join(evidence, 'electron.json')), { code: 'ENOENT' })
  const empty = new DatabaseSync(dbPath)
  empty.exec('DELETE FROM hosts')
  empty.close()
  assert.equal(command('process', run, ...args).status, 0)
})
