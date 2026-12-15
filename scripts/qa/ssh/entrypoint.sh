#!/bin/sh
# Initializes a disposable OpenSSH stand and runs sshd in the foreground.
set -eu

export PATH=/usr/sbin:/usr/bin:/sbin:/bin
run=/run/lucidssh-qa
user=qa
home=/home/qa

[ "$(id -u)" = 0 ] || { echo 'container must start as root to drop to the unprivileged account' >&2; exit 1; }

case "${1:-serve}" in
  check-isolation)
    rules=$(nft list table inet lucidssh_qa)
    [ "$(printf '%s\n' "$rules" | sha256sum)" = "$(cat "$run/network.rules")" ]
    ;;
  set-password)
    IFS= read -r password || exit 1
    [ "${#password}" -ge 24 ] || { echo 'synthetic password too short' >&2; exit 1; }
    # chpasswd reads the secret from stdin only; it never reaches image, env, argv or logs.
    printf '%s:%s\n' "$user" "$password" | chpasswd
    password=
    : > "$run/password.set"
    ;;
  install-key)
    IFS= read -r key || exit 1
    case "$key" in
      'ssh-ed25519 '*) ;;
      *) echo 'expected one Ed25519 public key' >&2; exit 1 ;;
    esac
    umask 077
    mkdir -p "$home/.ssh"
    printf '%s\n' "$key" > "$home/.ssh/authorized_keys"
    chown "$user:$user" "$home/.ssh" "$home/.ssh/authorized_keys"
    chmod 700 "$home/.ssh"
    chmod 600 "$home/.ssh/authorized_keys"
    : > "$run/key.set"
    ;;
  serve)
    umask 077
    mkdir -p "$run/host" /run/sshd
    gateway=${2:-}
    case "$gateway" in
      ''|*[!0-9.]*) exit 1 ;;
    esac
    # This filter lives only in the disposable container's network namespace.
    nft -f - <<EOF
table inet lucidssh_qa {
  chain input {
    type filter hook input priority 0; policy drop;
    iifname "eth0" ip saddr $gateway tcp dport 22 accept
  }
  chain output {
    type filter hook output priority 0; policy drop;
    oifname "eth0" ip daddr $gateway tcp sport 22 ct state established accept
  }
  chain forward {
    type filter hook forward priority 0; policy drop;
  }
}
EOF
    rules=$(nft list table inet lucidssh_qa)
    printf '%s\n' "$rules" | sha256sum > "$run/network.rules"
    chmod 700 "$run/host"
    rm -f "$run/host/ssh_host_ed25519_key" "$run/host/ssh_host_ed25519_key.pub"
    ssh-keygen -q -t ed25519 -N '' -C 'lucidssh-qa-host' -f "$run/host/ssh_host_ed25519_key"
    chmod 644 "$run/host/ssh_host_ed25519_key.pub"
    cat > "$run/sshd_config" <<'EOF'
Port 22
ListenAddress 0.0.0.0
HostKey /run/lucidssh-qa/host/ssh_host_ed25519_key
HostKeyAlgorithms ssh-ed25519
PubkeyAcceptedAlgorithms ssh-ed25519
PermitRootLogin no
AllowUsers qa
PasswordAuthentication yes
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitEmptyPasswords no
UsePAM no
UseDNS no
AllowAgentForwarding no
AllowTcpForwarding no
X11Forwarding no
PermitTunnel no
GatewayPorts no
PermitUserEnvironment no
PidFile /run/lucidssh-qa/sshd.pid
PrintMotd no
PrintLastLog no
StrictModes yes
LogLevel INFO
EOF
    : > "$run/host-key.ready"
    while [ ! -f "$run/password.set" ] || [ ! -f "$run/key.set" ]; do sleep 0.1; done
    exec setpriv --bounding-set=-net_admin /usr/sbin/sshd -D -e -f "$run/sshd_config"
    ;;
  *)
    echo 'unknown operation' >&2
    exit 1
    ;;
esac
