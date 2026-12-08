#!/usr/bin/env bash
# LucidSSH portable QA toolchain for Linux/WSL (spec: .scratch/qa-infrastructure/spec.md, Q3).
#
# Pins and reuses an official Node.js runtime per platform: verifies the signed
# SHASUMS256 manifest (Node.js release-manager keys) and the archive SHA-256
# before any dependency operation, and runs commands with a child-process-only
# PATH. Never touches the system Node, shell profiles, global npm config or the
# machine PATH. Regulations: private/QA_Workflow.md.
#
# Usage:
#   bash toolchain.sh [-v <version>] ensure                     verify/prepare the cache, print runtime info
#   bash toolchain.sh [-v <version>] run -- <cmd> [args...]     ensure + run <cmd> with the QA runtime on PATH
#   bash toolchain.sh [-v <version>] test [-- <vitest args...>] rebuild:test -> vitest -> rebuild:app, with live ABI probes
#   bash toolchain.sh [-v <version>] guard                      block dev/dist unless the natives match the Electron ABI
set -euo pipefail

# Sourcing would leak the QA PATH into the caller's shell; run as a child process.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
  echo "toolchain: do not source this script; run it as a child process: bash scripts/qa/toolchain.sh ..." >&2
  return 1
fi

readonly ACTIVE_NODE_VERSION='22.23.5'
readonly EXPECTED_NPM_VERSION='10.9.9'
readonly ALLOWED_VERSIONS=("$ACTIVE_NODE_VERSION" '22.23.4') # 22.23.4: explicit reproduction of earlier results
# Active Node.js release-manager keys (https://github.com/nodejs/release-keys, checked 2026-12).
# Adding a key is a conscious edit here, cross-checked against that repo.
readonly RELEASE_KEY_FPS=(
  5BE8A3F6C8A5C01D106C0AD820B1A390B168D356
  DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7
  CC68F5A3106FF448322E48ED27F5E38D5B0A215F
  890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4
  C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C
  108F52B48DB57BB0CC439B2997B01419BD92F80A
  655F3B5C1FB3FA8D1A0CA6BDE4A7D232B936D2FD
  A363A499291CBBC940DD62E41F10027AF002F8B0
)
readonly KEYS_BASE_URL='https://raw.githubusercontent.com/nodejs/release-keys/main/keys'
readonly DIST_BASE_URL='https://nodejs.org/dist'
# Live ABI probes: load the native modules and run a real query (spec Q3/acceptance).
readonly NODE_PROBE_JS='const db=require("better-sqlite3")(":memory:");db.exec("CREATE TABLE t(a)");db.prepare("INSERT INTO t VALUES (?)").run(1);require("keytar");console.log(JSON.stringify({runtime:"node",version:process.version,modules:process.versions.modules,napi:process.versions.napi}))'
readonly ELECTRON_PROBE_JS='const db=require("better-sqlite3")(":memory:");db.exec("CREATE TABLE t(a)");db.prepare("INSERT INTO t VALUES (?)").run(1);require("keytar");console.log(JSON.stringify({runtime:"electron",electron:process.versions.electron,modules:process.versions.modules,napi:process.versions.napi}))'

die()  { echo "toolchain: ERROR: $*" >&2; exit 1; }
info() { echo "toolchain: $*"; }

# Temporary pin directory, removed on any exit until the cache is moved into place.
PIN_TMP=""
cleanup() { [[ -n "$PIN_TMP" && -d "$PIN_TMP" ]] && rm -rf "$PIN_TMP"; return 0; }
trap cleanup EXIT

# --- arguments -------------------------------------------------------------
NODE_VERSION="$ACTIVE_NODE_VERSION"
while [[ $# -gt 0 ]]; do
  case "$1" in
    -v|--node-version) NODE_VERSION="${2:?missing version}"; shift 2 ;;
    ensure|run|test|guard) COMMAND="$1"; shift; break ;;
    *) die "unknown argument: $1" ;;
  esac
done
: "${COMMAND:?usage: toolchain.sh [-v <version>] ensure|run|test|guard [-- args...]}"
[[ " ${ALLOWED_VERSIONS[*]} " == *" $NODE_VERSION "* ]] || \
  die "version $NODE_VERSION is not an agreed QA version (${ALLOWED_VERSIONS[*]}); no silent fallback"

# --- locations ---------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
case "$REPO_ROOT" in
  /mnt/*) die "Windows working copy ($REPO_ROOT): WSL QA uses its own copy on the Linux filesystem" ;;
esac
CACHE_ROOT="${LUCIDSSH_QA_TOOLCHAIN_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/lucidssh-qa/toolchain}"
case "$CACHE_ROOT" in
  /mnt/*) die "toolchain cache must live on the Linux filesystem, not $CACHE_ROOT" ;;
esac
VERSION_DIR="$CACHE_ROOT/$NODE_VERSION"
RUNTIME_DIR="$VERSION_DIR/linux-x64"           # archive + unpacked runtime + toolchain.json
RUNTIME_HOME="$RUNTIME_DIR/node-v$NODE_VERSION-linux-x64"
ARCHIVE="node-v$NODE_VERSION-linux-x64.tar.xz"
MARKER="$RUNTIME_DIR/toolchain.json"
GNUPG_DIR="$CACHE_ROOT/gnupg"                  # QA-local keyring; the user keyring is never touched

[[ "$(uname -sm)" == "Linux x86_64" ]] || die "unsupported platform $(uname -sm); expected Linux x86_64 (WSL or native)"

# --- helpers -----------------------------------------------------------------
fetch() { # <url> <out>
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then wget -q -O "$2" "$1"
  else die "need curl or wget"; fi
}

node_field() { "$1" -p "$2" | tr -d '\r'; } # <node binary> <js expr>

# Prints the measured runtime facts; fails if the runtime is not the pinned one.
check_runtime() { # <runtime home>
  local home="$1" node="$1/bin/node" version exec_path platform arch npm_version npm_path
  [[ -x "$node" ]] || die "runtime binary missing: $node"
  version="$(node_field "$node" 'process.version')"
  [[ "$version" == "v$NODE_VERSION" ]] || die "wrong runtime: $node is $version, expected v$NODE_VERSION"
  exec_path="$(node_field "$node" 'process.execPath')"
  [[ "$(realpath "$exec_path")" == "$(realpath "$node")" ]] || die "unexpected execPath: $exec_path"
  platform="$(node_field "$node" 'process.platform')"; arch="$(node_field "$node" 'process.arch')"
  [[ "$platform/$arch" == "linux/x64" ]] || die "wrong runtime platform: $platform/$arch"
  npm_path="$(PATH="$home/bin:$PATH" command -v npm)"
  [[ "$npm_path" == "$home/bin/"* ]] || die "npm resolved outside the cache: $npm_path"
  npm_version="$(PATH="$home/bin:$PATH" npm --version)"
  [[ "$npm_version" == "$EXPECTED_NPM_VERSION" ]] || die "wrong npm: $npm_version, expected $EXPECTED_NPM_VERSION"
  info "runtime {\"node\":\"$version\",\"npm\":\"$npm_version\",\"platform\":\"$platform\",\"arch\":\"$arch\",\"modules\":\"$(node_field "$node" 'process.versions.modules')\",\"napi\":\"$(node_field "$node" 'process.versions.napi')\",\"execPath\":\"$exec_path\"}"
}

marker_field() { sed -n "s/.*\"$2\": *\"\([^\"]*\)\".*/\1/p" "$1"; } # <file> <key>

import_release_keys() {
  mkdir -p "$GNUPG_DIR"; chmod 700 "$GNUPG_DIR"
  local fp key_file="$PIN_TMP/release-key.asc"
  for fp in "${RELEASE_KEY_FPS[@]}"; do
    if ! gpg --homedir "$GNUPG_DIR" --batch --list-keys "$fp" >/dev/null 2>&1; then
      fetch "$KEYS_BASE_URL/$fp.asc" "$key_file"
      # The import exit code is not trusted (gpg-agent startup quirks on some
      # builds); success is verified by listing the key afterwards.
      gpg --homedir "$GNUPG_DIR" --batch --yes --import "$key_file" >/dev/null 2>&1 || true
      gpg --homedir "$GNUPG_DIR" --batch --list-keys "$fp" >/dev/null 2>&1 || die "failed to import release key $fp"
    fi
  done
  rm -f "$key_file"
}

verify_manifest_signature() { # <sig> <manifest>; prints the signer fingerprint
  local status signer primary fp
  # VALIDSIG is emitted only for a cryptographically valid signature; the exit
  # code is not trusted here (gpg-agent startup quirks), the status output is.
  status="$(gpg --homedir "$GNUPG_DIR" --batch --status-fd 1 --verify "$1" "$2" 2>/dev/null || true)"
  signer="$(printf '%s\n' "$status" | awk '$2=="VALIDSIG"{print $3; exit}')"
  primary="$(printf '%s\n' "$status" | awk '$2=="VALIDSIG"{print $12; exit}')" # set when a subkey signed
  for fp in "${RELEASE_KEY_FPS[@]}"; do
    [[ "$signer" == "$fp" || "$primary" == "$fp" ]] && { printf '%s' "$fp"; return 0; }
  done
  return 1
}

# Downloads, verifies and unpacks a fresh cache into a temporary sibling dir,
# then moves it into place. A partial cache never appears at the final path.
pin() {
  command -v gpg >/dev/null 2>&1 || die "gpg is required to verify the signed manifest; a new cache is not activated without it"
  command -v xz >/dev/null 2>&1 || die "xz is required to unpack the Node.js archive"
  command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required"
  mkdir -p "$VERSION_DIR"
  local manifest expected matches signer
  PIN_TMP="$(mktemp -d "$VERSION_DIR/.pin-XXXXXXXX")"
  manifest="$PIN_TMP/SHASUMS256.txt"
  info "pinning Node.js $NODE_VERSION: downloading the signed manifest"
  fetch "$DIST_BASE_URL/v$NODE_VERSION/SHASUMS256.txt" "$manifest"
  fetch "$DIST_BASE_URL/v$NODE_VERSION/SHASUMS256.txt.sig" "$manifest.sig"
  import_release_keys
  signer="$(verify_manifest_signature "$manifest.sig" "$manifest")" || \
    die "manifest signature is not from a pinned Node.js release manager; the new cache is not activated"
  info "manifest signature OK (key $signer)"
  matches="$(awk -v f="$ARCHIVE" '$2==f || $2=="*"f {print $1}' "$manifest")"
  [[ -n "$matches" && "$(printf '%s\n' "$matches" | wc -l)" -eq 1 ]] || die "no unique SHA-256 for $ARCHIVE in the manifest"
  expected="$matches"
  info "downloading $ARCHIVE"
  fetch "$DIST_BASE_URL/v$NODE_VERSION/$ARCHIVE" "$PIN_TMP/$ARCHIVE"
  (cd "$PIN_TMP" && printf '%s  %s\n' "$expected" "$ARCHIVE" | sha256sum -c - >/dev/null) || \
    die "SHA-256 mismatch for $ARCHIVE; the archive is not activated"
  info "SHA-256 OK: $expected"
  tar -xJf "$PIN_TMP/$ARCHIVE" -C "$PIN_TMP"
  check_runtime "$PIN_TMP/node-v$NODE_VERSION-linux-x64"
  {
    printf '{\n'
    printf '  "nodeVersion": "%s",\n' "$NODE_VERSION"
    printf '  "npmVersion": "%s",\n' "$EXPECTED_NPM_VERSION"
    printf '  "platform": "linux",\n  "arch": "x64",\n'
    printf '  "archive": "%s",\n' "$ARCHIVE"
    printf '  "archiveSha256": "%s",\n' "$expected"
    printf '  "archiveUrl": "%s",\n' "$DIST_BASE_URL/v$NODE_VERSION/$ARCHIVE"
    printf '  "manifestUrl": "%s",\n' "$DIST_BASE_URL/v$NODE_VERSION/SHASUMS256.txt"
    printf '  "signerFingerprint": "%s",\n' "$signer"
    printf '  "pinnedAtUtc": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf '  "nodeModules": "%s",\n' "$(node_field "$PIN_TMP/node-v$NODE_VERSION-linux-x64/bin/node" 'process.versions.modules')"
    printf '  "nodeNapi": "%s"\n' "$(node_field "$PIN_TMP/node-v$NODE_VERSION-linux-x64/bin/node" 'process.versions.napi')"
    printf '}\n'
  } > "$PIN_TMP/toolchain.json"
  [[ ! -e "$RUNTIME_DIR" ]] || die "cache path appeared during pinning: $RUNTIME_DIR; refusing to overwrite"
  mv "$PIN_TMP" "$RUNTIME_DIR"
  PIN_TMP=""
  info "cache pinned at $RUNTIME_DIR"
}

# --- ensure ------------------------------------------------------------------
ensure() {
  if [[ ! -e "$RUNTIME_DIR" ]]; then
    pin
  else
    [[ -f "$MARKER" ]] || die "ambiguous cache (no toolchain.json): $RUNTIME_DIR; remove it and re-run ensure"
    local f
    for f in nodeVersion platform arch archive archiveSha256; do
      [[ -n "$(marker_field "$MARKER" "$f")" ]] || die "unreadable $MARKER (no $f); remove $RUNTIME_DIR and re-run ensure"
    done
    [[ "$(marker_field "$MARKER" nodeVersion)" == "$NODE_VERSION" ]] || die "cache version mismatch in $MARKER; remove $RUNTIME_DIR and re-run ensure"
    [[ "$(marker_field "$MARKER" platform)/$(marker_field "$MARKER" arch)" == "linux/x64" ]] || die "cache platform mismatch in $MARKER"
    [[ "$(marker_field "$MARKER" archive)" == "$ARCHIVE" ]] || die "cache archive mismatch in $MARKER"
    [[ -f "$RUNTIME_DIR/$ARCHIVE" ]] || die "cached archive missing: $RUNTIME_DIR/$ARCHIVE; remove $RUNTIME_DIR and re-run ensure"
    info "verifying the cached archive (no download)"
    (cd "$RUNTIME_DIR" && printf '%s  %s\n' "$(marker_field "$MARKER" archiveSha256)" "$ARCHIVE" | sha256sum -c - >/dev/null) || \
      die "cached archive is corrupted: $RUNTIME_DIR/$ARCHIVE; remove $RUNTIME_DIR and re-run ensure"
    check_runtime "$RUNTIME_HOME"
    info "cache valid, no download: $RUNTIME_DIR"
  fi
}

# --- command wrappers ----------------------------------------------------------
qa_path() { export PATH="$RUNTIME_HOME/bin:$PATH"; hash -r; }

electron_bin() {
  local path_txt="$REPO_ROOT/node_modules/electron/path.txt"
  [[ -f "$path_txt" ]] || die "Electron binary not installed; run: bash $0 run -- npm run predev"
  local bin="$REPO_ROOT/node_modules/electron/dist/$(tr -d '\r\n' < "$path_txt")"
  [[ -f "$bin" ]] || die "Electron binary missing: $bin; run: bash $0 run -- npm run predev"
  printf '%s' "$bin"
}

# Runs the Electron-ABI probe; fails (blocking dev/dist) when the natives do not match.
probe_electron() {
  local out
  out="$(cd "$REPO_ROOT" && ELECTRON_RUN_AS_NODE=1 "$(electron_bin)" -e "$ELECTRON_PROBE_JS" 2>&1)" || \
    die "native modules do not match the Electron ABI; run: bash $0 test (or: bash $0 run -- npm run rebuild:app). Probe output: $out"
  info "Electron-ABI probe OK: $out"
}

cmd_run() {
  [[ $# -gt 0 ]] || die "run: no command given"
  cd "$REPO_ROOT" # the regulations run every command from the repository root
  qa_path
  local c p
  for c in node npm; do
    p="$(command -v "$c")" || die "run: $c not found on the QA PATH"
    [[ "$p" == "$RUNTIME_HOME/bin/"* ]] || die "run: $c resolved outside the cache: $p"
  done
  exec "$@"
}

# Restores the Electron ABI after the test phase; a failed restore stops everything (exit 3).
restore_app() { # <context message on success-path failure>
  if npm run rebuild:app; then die "$1; Electron ABI restored"; fi
  echo "toolchain: ERROR: ABI RESTORE FAILED - do not run dev/dist from this node_modules; recover with: bash $0 run -- npm run rebuild:app" >&2
  exit 3
}

cmd_test() {
  cd "$REPO_ROOT"
  [[ -f package.json ]] || die "package.json not found at $REPO_ROOT"
  qa_path
  local test_rc=0 probe
  info "cycle 1/4: npm run rebuild:test"
  npm run rebuild:test || restore_app "rebuild:test failed"
  info "cycle 2/4: live Node-ABI probe + vitest"
  probe="$(cd "$REPO_ROOT" && node -e "$NODE_PROBE_JS")" || restore_app "Node-ABI probe failed after rebuild:test"
  info "Node-ABI probe OK: $probe"
  npm test -- "$@" || test_rc=$?
  info "cycle 3/4: npm run rebuild:app (always, even after a failed test)"
  npm run rebuild:app || restore_app "after tests (vitest exit $test_rc)"
  info "cycle 4/4: live Electron-ABI probe"
  probe_electron
  info "cycle done: vitest exit code $test_rc"
  exit "$test_rc"
}

cmd_guard() {
  probe_electron
  info "guard OK: native modules match the Electron ABI; dev/dist may run"
}

# --- dispatch ------------------------------------------------------------------
ensure
case "$COMMAND" in
  ensure) ;;
  run)    [[ "${1:-}" == "--" ]] && shift; cmd_run "$@" ;;
  test)   [[ "${1:-}" == "--" ]] && shift; cmd_test "$@" ;;
  guard)  cmd_guard ;;
esac
