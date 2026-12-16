#!/usr/bin/env bash
# Linux QA launcher. See private/QA_Workflow.md for the local run lifecycle.
set -euo pipefail

if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
  echo 'Run this script as a child: bash scripts/qa/run.sh ...' >&2
  return 1
fi

stage=linux-x64-without-elevation-required
run= node= launcher= group_fd= kill_fd= main= started= prepared=0 ssh_action=

evidence() { "$node" --disable-warning=ExperimentalWarning "$script_dir/run-evidence.mjs" "$@"; }

stop_scope() {
  local handle="/proc/$$/fd/$group_fd" events deadline=$((SECONDS+10)) killed=0
  # cgroup.kill is opened on the verified cgroup; a reused unit name is irrelevant.
  while true; do
    if ! events="$(cat -- "$handle/cgroup.events" 2>/dev/null)"; then
      if [[ "$(readlink -- "$handle")" == *' (deleted)' ]]; then return 0; fi
    elif grep -Fxq 'populated 0' <<< "$events"; then
      return 0
    elif grep -Fxq 'populated 1' <<< "$events" && (( ! killed )); then
      printf 1 >&"$kill_fd" || return 1
      killed=1
    fi
    (( SECONDS < deadline )) || return 1
    sleep .05
  done
}

main_stopped() {
  [[ -n "$main" ]] || return 0
  local process_stat
  local -a fields
  if ! IFS= read -r process_stat 2>/dev/null < "/proc/$main/stat"; then
    [[ ! -d "/proc/$main" ]]
    return
  fi
  read -r -a fields <<< "${process_stat##*) }"
  [[ -n "${fields[19]:-}" && ( "${fields[19]}" != "$started" || "${fields[0]}" == [ZX] ) ]]
}

on_exit() {
  local code=$?
  trap - EXIT INT TERM
  if [[ -n "$kill_fd" ]] && ! stop_scope; then
    printf 'Could not confirm stop after %s\n' "$stage" >&2
    prepared=0 # Leave the marker in place if stopping cannot be established.
    stage=qa-scope-not-confirmed-stopped
    code=1
  fi
  if (( prepared )) && ! main_stopped; then
    prepared=0 # A live main outside the pinned scope is not safe to clean up.
    stage=qa-main-not-confirmed-stopped
    code=1
  fi
  if (( prepared )); then
    evidence finish "$run" "$owner" || code=1
    if (( ! code )); then evidence status "$run" "$owner" STOPPED "$stage" 0 || code=1; fi
  fi
  if (( code )); then
    if [[ -n "$run" && -n "$node" ]]; then
      case "$command" in
        smoke) evidence status "$run" "$owner" BLOCKED "$stage" "$code" 2>/dev/null || true ;;
        cleanup) evidence status "$run" "$owner" CLEANUP-BLOCKED "$stage" "$code" 2>/dev/null || true ;;
      esac
    fi
    printf '{"status":"BLOCKED","reason":"%s"}\n' "$stage" >&2
  fi
  exit "$code"
}

trap on_exit EXIT
trap 'if [[ "$stage" == running ]]; then stage=qa-stop-requested; exit 0; else exit 1; fi' INT TERM
[[ "$(uname -sm)" == 'Linux x86_64' ]]
uid="$(id -u)"
[[ "$uid" != 0 && "$uid" == "$(id -ru)" ]]
passwd_entry="$(getent -s files passwd "$uid")"
[[ -n "$passwd_entry" ]]
owner="uid:$uid:$(cat /etc/machine-id)"
home="$(cut -d: -f6 <<< "$passwd_entry")"

stage=unsafe-environment
umask 077
[[ "$HOME" == "$home" && "$(realpath -e -- "$home")" == "$home" && "$(stat -c '%u' -- "$home")" == "$uid" ]]
[[ "${XDG_CONFIG_HOME:-$home/.config}" == "$home/.config" ]]
[[ "${XDG_CACHE_HOME:-$home/.cache}" == "$home/.cache" ]]
[[ "${XDG_DATA_HOME:-$home/.local/share}" == "$home/.local/share" ]]
if compgen -e | grep -E '^(ELECTRON_|PORTABLE_EXECUTABLE_|VITE_|APPIMAGE|APPDIR$|NODE_OPTIONS$|NODE_PATH$|DEBUG$|CHROME_|GIT_|NPM_|npm_|NO_SANDBOX$|REMOTE_DEBUGGING_PORT$|V8_INSPECTOR_|LD_|BASH_ENV$|LUCIDSSH_QA_TOOLCHAIN_ROOT$)' >/dev/null; then exit 1; fi
root="$home/.local/share/lucidssh-qa"
[[ "$root" != /mnt/* && "$(realpath -m -- "$root/toolchain")" == "$root/toolchain" ]]
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"

stage=invalid-run-arguments
command="${1:-}"
[[ "$command" == init || "$command" == smoke || "$command" == cleanup || "$command" == ssh ]]
shift
mode=dev artifact=- artifact_sha=- asar_sha=- commit= dry_run=0 confirmation= run_id=
diagnostics=()
protected=("$home/.config/LucidSSH" "$home/.config/lucidssh" "$home/.cache/LucidSSH" "$home/.cache/lucidssh")
while (( $# )); do
  case "$1" in
    --run-id) run_id="${2:?}"; shift ;;
    --mode) mode="${2:?}"; shift ;;
    --artifact) artifact="${2:?}"; shift ;;
    --sha256) artifact_sha="${2:?}"; shift ;;
    --asar-sha256) asar_sha="${2:?}"; shift ;;
    --commit) commit="${2:?}"; shift ;;
    --protected-root) protected+=("${2:?}"); shift ;;
    --chromium-log) diagnostics=(chromium-log) ;;
    --dry-run) dry_run=1 ;;
    --confirm-plan) confirmation="${2:?}"; shift ;;
    --action) ssh_action="${2:?}"; shift ;;
    *) exit 1 ;;
  esac
  shift
done
if (( ${#diagnostics[@]} )); then [[ "$command" == smoke && "$mode" == unpacked ]]; fi
if [[ "$command" != init ]]; then
  [[ "$run_id" =~ ^[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}-[a-f0-9-]{36}$ ]]
  run="$root/runs/$run_id"
fi

stage=toolchain-preflight
verified="$(bash "$script_dir/toolchain.sh" run -- node -p process.execPath)"
runtime_json="$(sed -n 's/^toolchain: runtime \(.*\)$/\1/p' <<< "$verified")"
[[ -n "$runtime_json" ]]
node="${verified##*$'\n'}"
[[ "$node" == "$root"/toolchain/*/bin/node && -x "$node" ]]

if [[ "$command" == init ]]; then
  stage=init-failed
  if [[ -z "$commit" ]]; then commit="$(git -C "$script_dir/../.." rev-parse HEAD)"; fi
  evidence init "$root" "$owner" "$commit" "${protected[@]}"
  exit 0
fi
if [[ "$command" == cleanup ]]; then
  stage=cleanup-plan-required-or-changed
  if (( dry_run )) && [[ -z "$confirmation" ]]; then evidence dry-run "$run" "$owner"
  elif (( ! dry_run )) && [[ -n "$confirmation" ]]; then evidence apply "$run" "$owner" "$confirmation"
  else exit 1
  fi
  exit 0
fi
if [[ "$command" == ssh ]]; then
  [[ "$ssh_action" == start || "$ssh_action" == verify ]]
  stage=ssh-stand-blocked
  "$node" --disable-warning=ExperimentalWarning "$script_dir/ssh/stand.mjs" "$ssh_action" "$run" "$owner"
  exit 0
fi
stage=working-instance-must-be-closed
if pgrep -u "$uid" -x 'lucidssh|electron' >/dev/null; then exit 1; else [[ "$?" == 1 ]]; fi
stage=desktop-required
[[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]]
stage=qa-scope-unavailable
systemctl --user show --property=Version --value >/dev/null

stage=launch-preflight
work="$run/volatile/work"
runtime_b64="$(printf '%s' "$runtime_json" | base64 -w0)"
launch="$(evidence prepare "$run" "$owner" "$mode" "$artifact" "$artifact_sha" "$asar_sha" "$runtime_b64" "${diagnostics[@]}")"
prepared=1
if [[ "$mode" == dev ]]; then
  [[ "$(realpath -e -- "$work/scripts/qa/toolchain.sh")" == "$work/scripts/qa/toolchain.sh" ]]
  guard="$(bash "$work/scripts/qa/toolchain.sh" guard)"
  abi="$(sed -n 's/^toolchain: Electron-ABI probe OK: \(.*\)$/\1/p' <<< "$guard" | base64 -w0)"
  evidence abi "$run" "$owner" "$abi"
fi
get_launch_field() { printf '%s' "$launch" | "$node" -pe "JSON.parse(require('node:fs').readFileSync(0,'utf8')).$1"; }
exe="$(get_launch_field executable)"
flag="$(get_launch_field flag)"
temp="$(get_launch_field temp)"
# Chromium's SingletonSocket must fit in sockaddr_un even when the run path is long.
exec {temp_fd}<"$temp"
short_temp="/proc/$$/fd/$temp_fd"
# Chromium's XDG portal setup asks systemd to move main out of the pinned scope.
app_bus='DBUS_SESSION_BUS_ADDRESS=unix:path=/dev/null'
config="$(get_launch_field xdg.config)"
cache="$(get_launch_field xdg.cache)"
data="$(get_launch_field xdg.data)"
[[ "$(evidence hash "$exe")" == "$(get_launch_field artifactHash)" ]]

args=("$exe" "$flag")
chromium_log="$(get_launch_field 'chromiumLog ?? ""')"
launcher_output=/dev/null
if [[ -n "$chromium_log" ]]; then
  args+=(--enable-logging=file "--log-file=$chromium_log")
  launcher_output="$short_temp/electron-stdio.log"
fi
if [[ "$mode" == dev ]]; then
  args=("$node" "$(dirname "$node")/../lib/node_modules/npm/bin/npm-cli.js" run dev -- -- "$flag")
fi
stage=process-start-failed
cd -- "$work"
unit="lucidssh-qa-$run_id.scope"
[[ -z "$(systemctl --user show --property=ControlGroup --value "$unit")" ]]
gate="$run/volatile/.scope-pinned"
[[ ! -e "$gate" && ! -L "$gate" ]]
# Hold the synthetic startup shell until the kernel cgroup is pinned by the supervisor.
systemd-run --user --scope --quiet --unit="$unit" --property=TimeoutStopSec=10s -- \
  bash -c 'gate=$1; output=$2; shift 2; deadline=$((SECONDS+15)); until [[ -f "$gate" ]]; do
    (( SECONDS < deadline )) || exit 1; sleep .05
  done; exec "$@" >"$output" 2>&1' -- "$gate" "$launcher_output" env \
  "PATH=$(dirname "$node"):$PATH" "TMPDIR=$short_temp" "$app_bus" \
  "XDG_CONFIG_HOME=$config" "XDG_CACHE_HOME=$cache" "XDG_DATA_HOME=$data" "${args[@]}" >/dev/null 2>&1 &
launcher=$!
stage=qa-cgroup-not-pinned
deadline=$((SECONDS+10))
while (( SECONDS < deadline )) && kill -0 "$launcher" 2>/dev/null; do
  cgroup="$(systemctl --user show --property=ControlGroup --value "$unit")"
  if [[ -z "$cgroup" ]]; then sleep .1; continue; fi
  [[ "$cgroup" == /*/"$unit" && "$(realpath -e -- "/sys/fs/cgroup$cgroup")" == "/sys/fs/cgroup$cgroup" ]]
  exec {group_fd}<"/sys/fs/cgroup$cgroup"
  pids="/proc/$$/fd/$group_fd/cgroup.procs"
  grep -Fx -- "$launcher" "$pids" >/dev/null
  invocation="$(systemctl --user show --property=InvocationID --value "$unit")"
  [[ "$invocation" =~ ^[0-9a-f]{32}$ && "$invocation" != 00000000000000000000000000000000 ]]
  exec {kill_fd}>"/proc/$$/fd/$group_fd/cgroup.kill"
  (set -o noclobber; : > "$gate")
  break
done
[[ -n "$kill_fd" ]]

stage=electron-identity-or-profile-mismatch
deadline=$((SECONDS+60))
while (( SECONDS < deadline )) && kill -0 "$launcher" 2>/dev/null; do
  while read -r pid; do
    proc="/proc/$pid"
    [[ -O "$proc" ]] || continue
    IFS= read -r process_stat < "$proc/stat" || continue
    read -r -a fields <<< "${process_stat##*) }"
    actual="$(readlink -- "$proc/exe" 2>/dev/null)" || continue
    [[ -n "$actual" ]] || continue
    if [[ "$mode" == appimage ]]; then
      [[ "$actual" == "$temp"/.mount_*/*/lucidssh || "$actual" == "$temp"/.mount_*/lucidssh ]] || continue
    else
      [[ "$actual" == "$exe" ]] || continue
    fi
    # Sample both NUL-separated files before Chromium rewrites its startup memory.
    mapfile -d '' -t argv < "$proc/cmdline" || continue
    mapfile -d '' -t envp < "$proc/environ" || continue
    (( ${#argv[@]} )) || continue
    if [[ "$mode" != appimage && "${argv[0]}" != "$actual" ]]; then continue; fi
    if [[ "$mode" == dev ]]; then
      # Chromium helpers share the executable. The actual main is spawned by electron-vite's Node.
      [[ "$(readlink -- "/proc/${fields[1]}/exe" 2>/dev/null || true)" == "$node" ]] || continue
    elif [[ "$mode" == unpacked ]]; then
      [[ "$pid" == "$launcher" ]] || continue
    fi
    profile_flags=()
    log_flags=()
    for arg in "${argv[@]}"; do
      case "$arg" in
        --type|--type=*) continue 2 ;;
        --user-data-dir|--user-data-dir=*) profile_flags+=("$arg") ;;
        --enable-logging|--enable-logging=*|--log-file|--log-file=*) log_flags+=("$arg") ;;
        --inspect*|--remote-debugging*|--no-sandbox*|--disable-setuid-sandbox*) exit 1 ;;
      esac
    done
    [[ "${#profile_flags[@]}" == 1 && "${profile_flags[0]}" == "$flag" ]]
    if [[ -n "$chromium_log" ]]; then
      [[ "${#log_flags[@]}" == 2 && "${log_flags[0]}" == --enable-logging=file &&
        "${log_flags[1]}" == "--log-file=$chromium_log" ]]
    else
      [[ "${#log_flags[@]}" == 0 ]]
    fi
    expected_env=("XDG_CONFIG_HOME=$config" "XDG_CACHE_HOME=$cache" "XDG_DATA_HOME=$data" "$app_bus")
    if [[ "$mode" == appimage ]]; then expected_env+=("APPIMAGE=$exe"); fi
    for expected in "${expected_env[@]}"; do
      printf '%s\0' "${envp[@]}" | grep -Fzx -- "$expected" >/dev/null
    done
    started="${fields[19]}"
    main="$pid"
    stage=electron-left-qa-scope-before-ready
    grep -Fx -- "$main" "$pids" >/dev/null
    argc="${#argv[@]}"
    main_exe="$actual"
    break
  done < "$pids"
  [[ -z "$main" ]] || break
  sleep .005
done
[[ -n "$main" ]]
stage=electron-profile-not-observed
# Chromium can rewrite its Linux process title after startup. Keep the verified
# argv sample and require the same live main while waiting for profile files.
until evidence process "$run" "$owner" "$main" "$started" "$main_exe" "$invocation" main "$argc" 2>/dev/null; do
  (( SECONDS < deadline ))
  grep -Fx -- "$main" "$pids" >/dev/null
  process_stat="$(cat "/proc/$main/stat")"
  read -r -a fields <<< "${process_stat##*) }"
  [[ "${fields[19]}" == "$started" && "$(readlink -- "/proc/$main/exe")" == "$main_exe" ]]
  sleep .25
done
stage=protected-files-changed
evidence snapshot "$run" "$owner" ready
stage=electron-left-qa-scope-before-ready
grep -Fx -- "$main" "$pids" >/dev/null
stage=electron-identity-changed-before-ready
process_stat="$(cat "/proc/$main/stat")"
read -r -a fields <<< "${process_stat##*) }"
[[ "${fields[19]}" == "$started" ]]
stage=running
evidence status "$run" "$owner" READY process-and-paths-observed 0
printf 'READY: %s (close the LucidSSH window when finished)\n' "$run"
while grep -Fx -- "$main" "$pids" >/dev/null 2>&1; do sleep .25; done
deadline=$((SECONDS+3))
while kill -0 "$launcher" 2>/dev/null && (( SECONDS < deadline )); do sleep .1; done
reason=qa-scope-stopped-main-exit-unavailable
if ! kill -0 "$launcher" 2>/dev/null; then
  stage=electron-launcher-exit-failed
  wait "$launcher"
  reason=qa-scope-stopped
fi
stage=stopping-qa-scope
stop_scope
exec {kill_fd}>&-
kill_fd=
stage=qa-main-not-confirmed-stopped
main_stopped
stage=protected-files-changed
prepared=0
evidence finish "$run" "$owner"
evidence status "$run" "$owner" STOPPED "$reason" 0
