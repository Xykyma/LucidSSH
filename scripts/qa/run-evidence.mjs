// Local evidence/file operations shared by the Windows and Linux QA launchers.
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const windows = process.platform === 'win32'
const runName = /^\d{8}T\d{6}Z-[a-f0-9]{12}-[a-f0-9-]{36}$/
const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const receiptName = 'owned-credential.json'
const protectedEntries = [
  'config.json', 'hosts.db', 'hosts.db-wal', 'hosts.db-shm',
  'history.db', 'history.db-wal', 'history.db-shm', 'known_hosts',
  'profile.id', 'backups', 'Local State', 'Preferences', 'Cache', 'Code Cache', 'GPUCache'
]

function requireCondition(condition, code) {
  if (!condition) throw new Error(code)
}

function failureCode(error) {
  const reason = error.code ?? error.message
  return /^[a-z0-9-]+$/i.test(reason) ? reason : 'evidence-operation-failed'
}

function pathKey(path) {
  return windows ? path.toLowerCase() : path
}

function inside(parent, child) {
  return pathKey(child).startsWith(pathKey(parent + sep))
}

function mountedPaths() {
  if (windows) return []
  return readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map((line) =>
    line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))))
}

function assertNoNestedMount(path, mounts) {
  requireCondition(!mounts.some((target) => target === path || inside(path, target)), 'mounted-path')
}

function stat(path) {
  try {
    return lstatSync(path, { bigint: true })
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function checkPath(path, allowMissing = false) {
  // Control characters are valid in some filenames but ambiguous in operator evidence.
  // eslint-disable-next-line no-control-regex
  const controlCharacters = /[\u0000-\u001f]/u
  requireCondition(typeof path === 'string' && isAbsolute(path) && resolve(path) === path &&
    !controlCharacters.test(path) && (!windows || /^[A-Z]:\\[^:]*$/i.test(path)), 'invalid-absolute-path')
  if (windows) {
    requireCondition(path.slice(3).split(sep).every((part) => !/[. ]$/.test(part)), 'ambiguous-path')
  }
  if (dirname(path) !== path) checkPath(dirname(path), allowMissing)
  const entry = stat(path)
  if (!entry && allowMissing) return null
  requireCondition(entry && !entry.isSymbolicLink() &&
    pathKey(realpathSync.native(path)) === pathKey(path), 'path-missing-or-redirected')
  return entry
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function identity(entry) {
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`
}

function version(entry) {
  return `${identity(entry)}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`
}

function hashFile(path) {
  const before = checkPath(path)
  requireCondition(before.isFile() && before.nlink === 1n, 'file-not-private-regular')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  const hash = createHash('sha256')
  try {
    requireCondition(version(before) === version(fstatSync(fd, { bigint: true })), 'unstable-file')
    const buffer = Buffer.alloc(65536)
    for (let count; (count = readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, count))
    requireCondition(version(before) === version(fstatSync(fd, { bigint: true })) &&
      version(before) === version(checkPath(path)), 'unstable-file')
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function json(path) {
  requireCondition(checkPath(path).isFile(), 'expected-json-file')
  return JSON.parse(readFileSync(path, 'utf8'))
}

function write(path, content) {
  checkPath(path, true)
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
  renameSync(temp, path)
}

function writeJson(path, data) {
  write(path, `${JSON.stringify(data, null, 2)}\n`)
}

function init(root, owner, sha, protectedRoots) {
  requireCondition(owner && /^[a-f0-9]{40}$/.test(sha) && protectedRoots.length > 0, 'missing-run-provenance')
  requireCondition(checkPath(root).isDirectory(), 'invalid-qa-root')
  for (const protectedRoot of protectedRoots) {
    checkPath(protectedRoot, true)
    requireCondition(pathKey(root) !== pathKey(protectedRoot) && !inside(root, protectedRoot) &&
      !inside(protectedRoot, root), 'protected-root-overlaps-qa')
  }
  const runs = join(root, 'runs')
  checkPath(runs, true)
  mkdirSync(runs, { mode: 0o700, recursive: true })
  checkPath(runs)
  const utc = new Date().toISOString()
  const runId = `${utc.slice(0, 19).replace(/[-:]/g, '')}Z-${sha.slice(0, 12)}-${randomUUID()}`
  const run = join(runs, runId)
  mkdirSync(run, { mode: 0o700 })
  const evidence = join(run, 'evidence')
  const volatile = join(run, 'volatile')
  mkdirSync(evidence, { mode: 0o700 })
  mkdirSync(volatile, { mode: 0o700 })
  for (const dir of ['profiles', 'portable', 'ssh', 'work']) mkdirSync(join(volatile, dir), { mode: 0o700 })
  for (const dir of ['logs', 'screenshots']) mkdirSync(join(evidence, dir), { mode: 0o700 })
  writeJson(join(run, 'resources.json'), {
    schema: 2, runId, utc, sha, owner, platform: process.platform, arch: process.arch,
    protectedRoots, directory: identity(checkPath(run)), volatile: identity(checkPath(volatile)), launch: null
  })
  write(join(evidence, 'QA-report.md'), `# LucidSSH QA — ${runId}

- UTC: ${utc}
- Commit: \`${sha}\`
- Platform: \`${process.platform}/${process.arch}\`
- Build, runtime, ABI/N-API and tree/patch: see [launch metadata](launch.json); add independently measured facts.
- Artifacts: [SHA-256](SHA256SUMS.txt) (after launch preparation).
- Isolation: [before](protected-before.json), [ready](protected-ready.json), [stopped](protected-stopped.json).
- SHA-256 snapshots do not detect reads or transient changes between snapshots. Profile separation is not an OS sandbox, and cleanup is not atomic.
- Unpacked hashes cover the executable and app.asar only, not the entire distribution.

| ID | Environment and artifact | Action | Expected | Observed | Status | Evidence kind | Operator / UTC | Relative evidence |
|---|---|---|---|---|---|---|---|---|
| Q2 | — | Native launch and profile isolation | Match | — | NOT RUN | — | — | — |
| Q2 lock | — | Repeat same profile and open a different one | Focus first; independent second | — | NOT RUN | — | — | — |
| SEC-01 | — | Fresh Windows Portable credential | Exact target absent before save; only that target removed | — | NOT RUN | — | — | — |
| Q4 | — | Dry-run and approved cleanup | Only run resources removed | — | NOT RUN | — | — | — |

Statuses: PASS, FAIL, BLOCKED, NOT RUN, N/A. Record only synthetic results.
For automated checks add command, mode, exit code, pass/skip counts and reasons.
`)
  return run
}

function openRun(run, owner) {
  const directory = checkPath(run)
  requireCondition(directory.isDirectory() && runName.test(basename(run)) &&
    basename(dirname(run)) === 'runs', 'invalid-run-path')
  const resourcesPath = join(run, 'resources.json')
  const resources = json(resourcesPath)
  requireCondition(resources.schema === 2 && resources.runId === basename(run) && identity(directory) === resources.directory &&
    resources.owner === owner && resources.platform === process.platform &&
    resources.arch === process.arch, 'run-identity-mismatch')
  return { run, resourcesPath, resources, evidence: join(run, 'evidence'), volatile: join(run, 'volatile') }
}

function checkVolatile({ volatile, resources }) {
  const base = checkPath(volatile, true)
  requireCondition(!base || (base.isDirectory() && identity(base) === resources.volatile), 'volatile-identity-mismatch')
  return base
}

function acquire({ run }, kind) {
  const lock = join(run, 'launch.active')
  mkdirSync(lock, { mode: 0o700 })
  writeFileSync(join(lock, kind), '', { flag: 'wx', mode: 0o600 })
  return lock
}

function release(lock, kind) {
  unlinkSync(join(lock, kind))
  rmdirSync(lock)
}

function git(work, ...args) {
  return execFileSync('git', ['-C', work, ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
}

function prepare(context, [mode, artifact, expectedHash, expectedAsar, runtimeBase64]) {
  const { run, resources, volatile, evidence } = context
  const lock = acquire(context, 'smoke')
  try {
    requireCondition(checkVolatile(context) && !checkPath(join(evidence, 'launch.json'), true), 'expected-new-run')
    requireCondition((windows ? ['dev', 'unpacked', 'portable'] : ['dev', 'unpacked', 'appimage']).includes(mode),
      'unsupported-launch-mode')
    const work = join(volatile, 'work')
    requireCondition(checkPath(work).isDirectory() && checkPath(join(work, '.git')).isDirectory(),
      'work-must-be-an-independent-checkout')
    requireCondition(pathKey(git(work, 'rev-parse', '--show-toplevel').toString().trim().replaceAll('/', sep)) === pathKey(work) &&
      git(work, 'rev-parse', 'HEAD').toString().trim() === resources.sha, 'work-revision-mismatch')
    requireCondition(!git(work, 'ls-files', '--others', '--exclude-standard', '-z').length, 'untracked-source')
    const patch = git(work, 'diff', '--no-ext-diff', '--binary', 'HEAD')
    requireCondition(mode === 'dev' || patch.length === 0, 'package-source-must-be-clean')
    const devExecutable = join(work, 'node_modules', 'electron', 'dist', windows ? 'electron.exe' : 'electron')
    if (mode === 'dev') artifact = devExecutable
    requireCondition(artifact && inside(work, artifact), 'artifact-outside-work')
    if (mode === 'unpacked') requireCondition(pathKey(basename(artifact)) === (windows ? 'lucidssh.exe' : 'lucidssh'), 'wrong-unpacked-executable')
    if (mode === 'portable') requireCondition(/^LucidSSH-Portable-.+-x64\.exe$/i.test(basename(artifact)), 'wrong-portable-artifact')
    if (mode === 'appimage') requireCondition(/^LucidSSH-.+-x64\.AppImage$/.test(basename(artifact)), 'wrong-appimage-artifact')
    const artifactHash = hashFile(artifact)
    requireCondition(mode === 'dev' || expectedHash === artifactHash, 'artifact-hash-mismatch')
    const sums = [[artifact, artifactHash]]
    if (mode === 'unpacked') {
      const asar = join(dirname(artifact), 'resources', 'app.asar')
      const asarHash = hashFile(asar)
      requireCondition(asarHash === expectedAsar, 'asar-hash-mismatch')
      sums.push([asar, asarHash])
    }

    snapshot(context, 'before')
    const profile = join(volatile, 'profiles', 'Chromium profile')
    const temp = join(volatile, 'tmp')
    const xdg = Object.fromEntries(['config', 'cache', 'data'].map((key) => [key, join(volatile, 'xdg', key)]))
    for (const dir of [profile, temp, ...(!windows ? Object.values(xdg) : [])]) {
      checkPath(dir, true)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      checkPath(dir)
      requireCondition(readdirSync(dir).length === 0, 'profile-not-empty')
    }
    const appDir = mode === 'portable' ? join(volatile, 'portable') : profile
    requireCondition(checkPath(appDir).isDirectory() && readdirSync(appDir).length === 0, 'app-profile-not-empty')
    const executable = mode === 'portable' ? join(appDir, basename(artifact)) : artifact
    if (mode === 'portable') {
      copyFileSync(artifact, executable, constants.COPYFILE_EXCL)
      requireCondition(hashFile(executable) === artifactHash, 'portable-copy-hash-mismatch')
    } else {
      writeFileSync(join(appDir, 'config.json'), '{"updates":{"autoCheck":false}}\n', { flag: 'wx', mode: 0o600 })
    }
    const runtime = JSON.parse(Buffer.from(runtimeBase64, 'base64').toString('utf8'))
    const launch = {
      mode, work, profile, appDir, temp, xdg, executable, artifact, artifactHash, asarHash: sums[1]?.[1] ?? null,
      sourceSha: resources.sha, sourceTree: git(work, 'rev-parse', 'HEAD^{tree}').toString().trim(),
      artifactBinding: mode === 'dev' ? 'measured local binary' : 'operator-supplied build digest verified',
      flag: `--user-data-dir=${profile}`, tree: patch.length ? 'tracked patch' : 'clean',
      patchSha256: patch.length ? digest(patch) : null,
      runtime: { node: runtime.node, npm: runtime.npm, modules: runtime.modules, napi: runtime.napi }
    }
    write(join(evidence, 'SHA256SUMS.txt'), sums.map(([file, sha]) => `${sha}  ${relative(run, file)}\n`).join(''))
    writeJson(join(evidence, 'launch.json'), launch)
    return launch
  } catch (error) {
    release(lock, 'smoke')
    throw error
  }
}

function portableId(dir) {
  const file = join(dir, 'profile.id')
  const entry = checkPath(file)
  requireCondition(entry.isFile() && entry.nlink === 1n && entry.size <= 64n, 'portable-identity-not-observed')
  const id = readFileSync(file, 'utf8').trim().toLowerCase()
  requireCondition(uuidV4.test(id), 'portable-identity-not-observed')
  return id
}

function recordProcess({ run, resourcesPath, resources, volatile, evidence }, [pid, started, executable, scope, role, argc]) {
  const launch = json(join(evidence, 'launch.json'))
  requireCondition(/^[1-9]\d*$/.test(pid) && started && scope && ['main', 'peer'].includes(role) &&
    /^[1-9]\d{0,3}$/.test(argc), 'invalid-process-evidence')
  requireCondition(checkPath(join(run, 'launch.active', 'smoke')).isFile() && checkPath(executable).isFile(),
    'process-evidence-outside-launch')
  if (role === 'peer') {
    requireCondition(launch.mode === 'unpacked' && resources.launch, 'lock-peer-requires-unpacked-main')
    launch.profile = launch.appDir = join(volatile, 'profiles', 'Lock peer profile')
    launch.flag = `--user-data-dir=${launch.profile}`
  }
  const packagedChild = ['portable', 'appimage'].includes(launch.mode)
  let observedProfileId
  if (launch.mode === 'portable') {
    requireCondition(inside(launch.temp, executable), 'portable-identity-not-observed')
    observedProfileId = portableId(launch.appDir)
    requireCondition(!checkPath(join(launch.profile, 'hosts.db'), true), 'portable-stores-overlap-chromium')
  } else if (launch.mode === 'appimage') {
    requireCondition(inside(launch.temp, executable), 'appimage-mount-outside-run')
  } else {
    requireCondition(pathKey(executable) === pathKey(launch.executable) && hashFile(executable) === launch.artifactHash,
      'electron-artifact-mismatch')
    if (launch.asarHash) {
      requireCondition(hashFile(join(dirname(executable), 'resources', 'app.asar')) === launch.asarHash,
        'asar-changed-during-start')
    }
  }
  const markers = ['Local State', 'Preferences', 'Code Cache', 'GPUCache', 'Session Storage']
  requireCondition(markers.some((name) => checkPath(join(launch.profile, name), true)), 'chromium-data-not-observed')
  requireCondition(readHosts(launch.appDir).length === 0, 'qa-profile-must-start-without-hosts')
  const main = {
    pid: Number(pid), started, executable, owner: resources.owner, scope, role,
    argvCount: Number(argc), flag: launch.flag, profileDir: relative(run, launch.profile),
    appDir: relative(run, launch.appDir), ...(observedProfileId ? { portableProfileId: observedProfileId } : {})
  }
  if (packagedChild) {
    const asar = join(dirname(executable), 'resources', 'app.asar')
    const sums = [[executable, hashFile(executable)], [asar, hashFile(asar)]]
    const manifest = join(evidence, 'SHA256SUMS.txt')
    const outer = readFileSync(manifest, 'utf8')
    write(manifest, outer + sums.map(([file, sha]) => `${sha}  ${relative(run, file)}\n`).join(''))
  }
  writeJson(resourcesPath, { ...resources, [role === 'peer' ? 'peer' : 'launch']: main })
  writeJson(join(evidence, role === 'peer' ? 'electron-peer.json' : 'electron.json'), main)
}

function lockPeer({ run, resources, volatile, evidence }) {
  const launch = json(join(evidence, 'launch.json'))
  requireCondition(launch.mode === 'unpacked' && resources.launch && checkPath(join(run, 'launch.active', 'smoke')).isFile(),
    'lock-peer-requires-unpacked-main')
  const profile = join(volatile, 'profiles', 'Lock peer profile')
  checkPath(profile, true)
  mkdirSync(profile, { mode: 0o700 })
  writeFileSync(join(profile, 'config.json'), '{"updates":{"autoCheck":false}}\n', { flag: 'wx', mode: 0o600 })
  return `--user-data-dir=${profile}`
}

function walk(path, visit, { links = false, device = null } = {}) {
  const entry = links ? stat(path) : checkPath(path, true)
  if (!entry) {
    visit(path, null)
    return
  }
  requireCondition(device === null || entry.dev === device, 'mounted-path')
  if (entry.isDirectory()) {
    checkPath(path)
    for (const child of readdirSync(path).sort()) walk(join(path, child), visit, { links, device: entry.dev })
    requireCondition(version(entry) === version(checkPath(path)), 'unstable-directory')
  } else {
    requireCondition(entry.isFile() || (links && (entry.isSymbolicLink() || entry.isSocket())), 'unsupported-file-type')
  }
  visit(path, entry)
}

function snapshot({ resources, evidence }, phase) {
  requireCondition(['before', 'pre-lock', 'ready', 'stopped'].includes(phase), 'invalid-snapshot-phase')
  const path = join(evidence, `protected-${phase}.json`)
  requireCondition(!checkPath(path, true), 'snapshot-already-recorded')
  const mounts = mountedPaths()
  const scopes = []
  for (const root of resources.protectedRoots) {
    const files = []
    try {
      const base = checkPath(root, true)
      requireCondition(!base || base.isDirectory(), 'protected-root-not-directory')
      assertNoNestedMount(root, mounts)
      const sidecars = base ? readdirSync(root).filter((name) => /^(?:hosts|history)\.db\.backup-v/.test(name)).sort() : []
      for (const name of [...protectedEntries, ...sidecars]) {
        walk(join(root, name), (file, entry) => files.push({
          path: relative(root, file),
          type: entry ? (entry.isFile() ? 'file' : 'directory') : 'missing',
          ...(entry?.isFile() ? { sha256: hashFile(file) } : {})
        }), { device: base?.dev ?? null })
      }
      requireCondition(base ? version(base) === version(checkPath(root)) : !checkPath(root, true),
        'unstable-protected-root')
      scopes.push({ root, files })
    } catch (error) {
      scopes.push({ root, error: failureCode(error), files })
    }
  }
  const before = phase === 'before' ? null : json(join(evidence, 'protected-before.json'))
  const ok = scopes.every((scope) => !scope.error) &&
    (!before || (before.status === 'PASS' && JSON.stringify(before.scopes) === JSON.stringify(scopes)))
  writeJson(path, { utc: new Date().toISOString(), status: ok ? 'PASS' : 'BLOCKED', scopes })
  requireCondition(ok, 'protected-snapshot-incomplete-or-changed')
}

function cleanupPlan(context) {
  const { run, resources, volatile } = context
  const base = checkVolatile(context)
  const entries = []
  if (base) {
    assertNoNestedMount(volatile, mountedPaths())
    walk(volatile, (path, entry) => {
      requireCondition(entry, 'unstable-cleanup-path')
      entries.push({
        path: relative(run, path), identity: identity(entry),
        type: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'link' : entry.isSocket() ? 'socket' : 'file',
        version: version(entry)
      })
    }, { links: true, device: base.dev })
  }
  const receiptPath = join(run, receiptName)
  const receipt = checkPath(receiptPath, true) ? json(receiptPath) : null
  const plan = {
    runId: resources.runId, owner: resources.owner, entries,
    manual: receipt && receipt.state !== 'removed' ? [{
      kind: 'windows-portable-credential', receipt: receiptName, sha256: hashFile(receiptPath)
    }] : [],
    retain: ['evidence/', 'resources.json', ...(receipt ? [receiptName] : [])]
  }
  return { ...plan, sha256: digest(JSON.stringify(plan)) }
}

function removePlannedEntry(run, entry, directories, remainingVersions, nextLink) {
  const file = join(run, entry.path)
  const parent = dirname(file)
  requireCondition(identity(checkPath(parent)) === directories.get(parent), 'cleanup-parent-changed')
  // shortcut: Windows requires a quiescent run directory, use handle-relative deletion if concurrent writers must be supported.
  // Pin the verified parent on Linux so replacing an ancestor cannot redirect unlink/rmdir.
  const fd = windows ? null : openSync(parent, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (fd !== null) {
      requireCondition(identity(fstatSync(fd, { bigint: true })) === directories.get(parent), 'cleanup-parent-changed')
    }
    const target = fd === null ? file : `/proc/self/fd/${fd}/${basename(file)}`
    const current = stat(target)
    requireCondition(current && identity(current) === entry.identity, 'cleanup-entry-changed')
    if (entry.type === 'directory') {
      requireCondition(current.isDirectory(), 'cleanup-entry-type-changed')
      rmdirSync(target)
    } else {
      const expected = remainingVersions.get(entry.identity) ?? entry.version
      requireCondition(version(current) === expected, 'cleanup-entry-changed')
      const alias = nextLink ? join(run, nextLink) : null
      if (alias) requireCondition(version(checkPath(alias)) === expected, 'cleanup-entry-changed')
      unlinkSync(target)
      if (alias) {
        // Unlink changes the ctime observed through the remaining hard links.
        const remaining = checkPath(alias)
        requireCondition(identity(remaining) === entry.identity && remaining.nlink === current.nlink - 1n &&
          remaining.size === current.size && remaining.mtimeNs === current.mtimeNs, 'cleanup-entry-changed')
        remainingVersions.set(entry.identity, version(remaining))
      }
    }
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function requireApprovedPlan(context, confirmation, plan) {
  const { sha256, ...approved } = json(join(context.evidence, 'cleanup-plan.json'))
  requireCondition(sha256 === confirmation && digest(JSON.stringify(approved)) === confirmation &&
    plan.sha256 === confirmation, 'cleanup-plan-changed')
}

function cleanup(context, confirmation) {
  const lock = acquire(context, 'cleanup')
  try {
    const path = join(context.evidence, 'cleanup-plan.json')
    const result = join(context.evidence, 'cleanup-result.json')
    const plan = cleanupPlan(context)
    if (!confirmation) {
      writeJson(path, plan)
      return { plan: path, entries: plan.entries.length, manual: plan.manual.length, sha256: plan.sha256 }
    }
    if (plan.entries.length === 0 && checkPath(result, true) && json(result).sha256 === confirmation) {
      return { removed: 0, alreadyClean: true }
    }
    requireApprovedPlan(context, confirmation, plan)
    requireCondition(plan.manual.length === 0, 'qa-credential-cleanup-pending')
    const directories = new Map([[context.run, identity(checkPath(context.run))]])
    const nextLinks = new Map()
    const lastLink = new Map()
    for (const { path, identity, type } of plan.entries) {
      if (type === 'directory') directories.set(join(context.run, path), identity)
      if (type === 'file') {
        if (lastLink.has(identity)) nextLinks.set(lastLink.get(identity), path)
        lastLink.set(identity, path)
      }
    }
    const remainingVersions = new Map()
    for (const entry of plan.entries) {
      removePlannedEntry(context.run, entry, directories, remainingVersions, nextLinks.get(entry.path))
    }
    writeJson(result, { utc: new Date().toISOString(), sha256: confirmation, removed: plan.entries.length })
    return { removed: plan.entries.length }
  } finally {
    release(lock, 'cleanup')
  }
}

export function credentialPresence(target, output) {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  requireCondition(lines.shift() === `Currently stored credentials for ${target}:`, 'credential-metadata-ambiguous')
  if (lines.length === 1 && lines[0] === '* NONE *') return false
  requireCondition(!lines.includes('* NONE *'), 'credential-metadata-ambiguous')
  const targets = lines.filter((line) => line.startsWith('Target:'))
  const types = lines.filter((line) => line.startsWith('Type:'))
  const legacyGeneric = targets[0] === `Target: LegacyGeneric:target=${target}` && types.length === 0
  const exactGeneric = (targets[0] === `Target: ${target}` || targets[0] === `Target: LegacyGeneric:target=${target}`) &&
    types.length === 1 && types[0] === 'Type: Generic'
  requireCondition(targets.length === 1 && (legacyGeneric || exactGeneric), 'credential-metadata-ambiguous')
  return true
}

export function removalDisposition(state, present, confirmedInterruptedSave) {
  if (state === 'created') {
    requireCondition(present && !confirmedInterruptedSave, 'credential-presence-mismatch')
    return 'created'
  }
  requireCondition(state === 'prepare', 'credential-receipt-mismatch')
  if (present) {
    requireCondition(confirmedInterruptedSave, 'interrupted-credential-ownership-unconfirmed')
    return 'interrupted-save'
  }
  requireCondition(!confirmedInterruptedSave, 'credential-presence-mismatch')
  return 'absent'
}

function readHosts(appDir, stoppedEvidence) {
  const dbPath = join(appDir, 'hosts.db')
  const entry = checkPath(dbPath)
  // Leave the new database alone until SQLite has written its header.
  requireCondition(entry.isFile() && entry.nlink === 1n && entry.size > 0n, 'invalid-hosts-db')
  const files = [dbPath]
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = checkPath(dbPath + suffix, true)
    requireCondition(!sidecar || (sidecar.isFile() && sidecar.nlink === 1n), 'invalid-hosts-db')
    if (sidecar && suffix === '-wal') files.push(dbPath + suffix)
  }
  if (!stoppedEvidence) return queryHosts(dbPath)

  // SQLite can create WAL sidecars even on a read-only connection.
  const scratch = mkdtempSync(join(stoppedEvidence, '.credential-db-'))
  try {
    for (const file of files) copyFileSync(file, join(scratch, basename(file)), constants.COPYFILE_EXCL)
    return queryHosts(join(scratch, basename(dbPath)))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function queryHosts(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare('SELECT id, credential_id FROM hosts LIMIT 2').all()
  } finally {
    db.close()
  }
}

function credential(context, [action, hostId, confirmation, witness]) {
  const stopped = ['authorize-removal', 'removed'].includes(action)
  requireCondition(windows && (stopped || ['prepare', 'created'].includes(action)) &&
    /^[1-9]\d{0,14}$/.test(hostId) && (stopped ? /^[a-f0-9]{64}$/.test(confirmation) : confirmation === undefined) &&
    (witness === undefined || (action === 'authorize-removal' && witness === 'confirmed-interrupted-save')),
    'invalid-portable-credential-operation')
  const lock = stopped ? acquire(context, 'credential') : null
  try {
    if (stopped) {
      requireApprovedPlan(context, confirmation, cleanupPlan(context))
      requireCondition(json(join(context.evidence, 'protected-stopped.json')).status === 'PASS',
        'portable-stop-not-confirmed')
    }
    return recordCredential(context, action, hostId, confirmation, witness !== undefined)
  } finally {
    if (lock) release(lock, 'credential')
  }
}

function recordCredential({ run, resources, evidence, volatile }, action, hostId, confirmation, confirmedInterruptedSave) {
  const path = join(run, receiptName)
  const launch = json(join(evidence, 'launch.json'))
  const portable = join(volatile, 'portable')
  requireCondition(launch.mode === 'portable' && launch.appDir === portable &&
    resources.launch?.portableProfileId === portableId(portable), 'credential-requires-fresh-portable-profile')
  if (['prepare', 'created'].includes(action)) {
    requireCondition(checkPath(join(run, 'launch.active', 'smoke'), true)?.isFile() &&
      checkPath(join(evidence, 'status-READY.json'), true)?.isFile(), 'credential-run-not-in-required-state')
  }

  const rows = readHosts(portable, confirmation ? evidence : undefined)
  const host = rows[0]
  requireCondition(rows.length === 1 && String(host.id) === hostId && uuidV4.test(host.credential_id),
    'expected-one-synthetic-portable-host')
  const target = `LucidSSH/${resources.launch.portableProfileId}/${host.credential_id.toLowerCase()}`
  const receipt = checkPath(path, true) ? json(path) : null
  const allowedStates = action === 'created' ? ['prepare'] : ['prepare', 'created']
  requireCondition(action === 'prepare' ? !receipt : receipt?.hostId === hostId && receipt.target === target &&
    allowedStates.includes(receipt.state),
    'credential-receipt-mismatch')
  if (confirmedInterruptedSave) {
    requireCondition(receipt.state === 'prepare' && receipt.portableStarted === resources.launch.started &&
      Date.parse(receipt.absentAt) >= Date.parse(receipt.portableStarted),
      'interrupted-credential-absence-not-recorded')
  }
  const output = execFileSync(join(process.env.SystemRoot, 'System32', 'cmdkey.exe'), [`/list:${target}`], {
    encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
  })
  const present = credentialPresence(target, output)
  const approvalPath = join(evidence, 'credential-removal-approved.json')
  if (action === 'authorize-removal') {
    const basis = removalDisposition(receipt.state, present, confirmedInterruptedSave)
    writeJson(approvalPath, {
      ...(basis === 'absent' ? {} : { target }),
      ...(basis === 'interrupted-save' ? {
        witness: 'operator-confirmed-save-for-prepared-host',
        hostId, portableStarted: receipt.portableStarted, absentAt: receipt.absentAt
      } : {}),
      basis, sha256: confirmation, utc: new Date().toISOString()
    })
    return { state: basis === 'absent' ? 'absence-confirmed' : 'removal-authorized' }
  }
  requireCondition(present === (action === 'created'), 'credential-presence-mismatch')
  let updated = { ...receipt, hostId, target, state: action }
  if (action === 'removed') {
    const approval = json(approvalPath)
    const correctBasis = receipt.state === 'created' ? approval.basis === 'created' :
      ['interrupted-save', 'absent'].includes(approval.basis)
    requireCondition(correctBasis && approval.target === (approval.basis === 'absent' ? undefined : target) &&
      approval.sha256 === confirmation, 'credential-removal-not-approved')
    updated = { ...updated, removalBasis: approval.basis }
  }
  if (action === 'prepare') {
    writeFileSync(path, `${JSON.stringify({
      ...updated, absentAt: new Date().toISOString(), portableStarted: resources.launch.started
    })}\n`, { flag: 'wx', mode: 0o600 })
  } else {
    writeJson(path, updated)
  }
  return { state: action }
}

function main() {
  const [operation, target, owner, ...args] = process.argv.slice(2)
  if (operation === 'init') {
    console.log(init(target, owner, args[0], args.slice(1)))
  } else if (operation === 'hash') {
    console.log(hashFile(target))
  } else {
    const context = openRun(target, owner)
    if (operation === 'snapshot') snapshot(context, args[0])
    else if (operation === 'prepare') console.log(JSON.stringify(prepare(context, args)))
    else if (operation === 'process') recordProcess(context, args)
    else if (operation === 'lock-peer') console.log(lockPeer(context))
    else if (operation === 'abi') {
      const { electron, modules, napi } = JSON.parse(Buffer.from(args[0], 'base64').toString('utf8'))
      requireCondition(/^\d+\.\d+\.\d+$/.test(electron) && /^\d+$/.test(modules) && /^\d+$/.test(napi), 'invalid-electron-abi')
      writeJson(join(context.evidence, 'electron-abi-probe.json'), { electron, modules, napi })
    }
    else if (operation === 'status') {
      const [status, reason, exitCode] = args
      requireCondition(['READY', 'STOPPED', 'BLOCKED', 'CLEANUP-BLOCKED'].includes(status) &&
        /^[a-z0-9-]+$/.test(reason) && /^\d+$/.test(exitCode), 'invalid-run-status')
      writeJson(join(context.evidence, `status-${status}.json`), {
        utc: new Date().toISOString(), status, reason, exitCode: Number(exitCode)
      })
    }
    else if (operation === 'credential') console.log(JSON.stringify(credential(context, args)))
    else if (operation === 'finish') {
      try {
        snapshot(context, 'stopped')
      } finally {
        release(join(target, 'launch.active'), 'smoke')
      }
    }
    else if (operation === 'dry-run') console.log(JSON.stringify(cleanup(context)))
    else if (operation === 'apply') {
      requireCondition(/^[a-f0-9]{64}$/.test(args[0]), 'cleanup-confirmation-required')
      console.log(JSON.stringify(cleanup(context, args[0])))
    } else requireCondition(false, 'unknown-evidence-operation')
  }
}

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    console.error(JSON.stringify({ status: 'BLOCKED', reason: failureCode(error) }))
    process.exitCode = 1
  }
}
