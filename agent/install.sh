#!/bin/sh
# Install or upgrade the Linux agent; --ca-cert FILE trusts a private server CA;
# --no-docker-access skips a group grant; --restricted installs a dedicated collector.
set -eu

fail() { printf 'servomon: %s\n' "$*" >&2; exit 1; }
usage() { printf '%s\n' 'Usage: install.sh [--server URL] [--name NAME] [--version vX.Y.Z] [--ca-cert FILE] [--no-docker-access | --restricted] | --uninstall' '--server is required for a new install; upgrades keep the existing configuration.'; }
server='' name='' version=latest uninstall=false ca_cert='' docker_access=true restricted=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --server|--name|--version|--ca-cert)
      flag=$1; shift
      [ "$#" -gt 0 ] || fail "$flag requires a value"
      case "$flag" in --server) server=$1;; --name) name=$1;; --version) version=$1;; --ca-cert) ca_cert=$1;; esac
      ;;
    --uninstall) uninstall=true;;
    --no-docker-access) docker_access=false;;
    --restricted) restricted=true;;
    --help|-h) usage; exit 0;;
    *) usage >&2; fail "Unknown option: $1";;
  esac
  shift
done

privileged() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo "$@"; fi
}
install_dir=/opt/servomon-agent
unit=/etc/systemd/system/servomon-agent.service
command_link=/usr/local/bin/servomon-agent
protected_dir=/etc/servomon-logs
protected_helper=/usr/local/libexec/servomon-log-host
exporter_prefix=/etc/systemd/system/servomon-log-exporter@
state_dir=/var/lib/servomon-agent
restricted_user=servomon-agent
if [ -e "$protected_dir/install.json" ] || [ -L "$protected_dir/install.json" ]; then
  restricted=true
fi
if [ "$restricted" = true ]; then
  [ "$(id -u)" -eq 0 ] || fail 'Restricted install/upgrade needs a host administrator running the verified installer as root'
  if [ ! -f "$protected_dir/install.json" ]; then
    [ "$uninstall" = false ] || fail 'No restricted installation exists'
    [ ! -e "$unit" ] && [ ! -e "$install_dir" ] && [ ! -e "$state_dir" ] && [ ! -e "$protected_dir" ] ||
      fail 'Restricted profile needs a clean install; do not reuse old identities. Uninstall and re-enroll explicitly.'
    [ -n "$server" ] || fail '--server is required for a restricted install'
    ! getent passwd "$restricted_user" >/dev/null && ! getent group "$restricted_user" >/dev/null ||
      fail "Dedicated name $restricted_user already exists; refusing to reuse it"
  fi
  for dir in "$install_dir" "$protected_dir" "$state_dir" /usr/local/libexec; do
    [ ! -L "$dir" ] || fail "Refusing linked restricted install directory: $dir"
  done
  if [ -e "$command_link" ] && [ "$(readlink "$command_link" 2>/dev/null)" != "$protected_helper" ]; then
    fail "Refusing to replace existing $command_link"
  fi
fi
# Upgrades keep the existing service user, whoever runs the upgrade.
existing_user=$(sed -n 's/^User=//p' "$unit" 2>/dev/null | head -n 1)
if [ "$restricted" = true ]; then
  service_user=$restricted_user
  service_home=$state_dir
else
  service_user=${existing_user:-${SUDO_USER:-$(id -un)}}
  service_home=$(getent passwd "$service_user" | cut -d: -f6)
  [ -n "$service_home" ] || fail "Cannot determine home for $service_user"
  if grep -qx '# Servomon: do not grant Docker access' "$unit" 2>/dev/null; then docker_access=false; fi
fi
as_service_user() {
  if [ "$(id -un)" = "$service_user" ]; then
    env HOME="$service_home" "$@"
  else
    runuser -u "$service_user" -- env HOME="$service_home" "$@"
  fi
}
if [ "$uninstall" = true ]; then
  printf 'Remove servomon-agent, including its credentials and identity? [y/N] ' >&2
  if read -r answer 2>/dev/null </dev/tty; then :; else read -r answer; fi
  case "$answer" in y|Y|yes|YES) ;; *) fail 'Uninstall cancelled';; esac
  privileged systemctl disable --now servomon-agent.service || true
  privileged rm -f "$unit"
  if [ "$restricted" = true ]; then
    systemctl disable --now servomon-log-exporter@docker.service servomon-log-exporter@journal.service || true
    rm -f "${exporter_prefix}docker.service" "${exporter_prefix}journal.service"
  fi
  privileged systemctl daemon-reload
  privileged rm -rf "$install_dir"
  if [ "$restricted" = true ]; then
    rm -rf "$state_dir" "$protected_dir"
    rm -f "$protected_helper"
    if [ "$(readlink "$command_link" 2>/dev/null)" = "$protected_helper" ]; then rm -f "$command_link"; fi
    # Account removal is explicit; a stale numeric UID must never be reassigned by install.
  elif [ "$(readlink "$command_link" 2>/dev/null)" = "$install_dir/servomon-agent" ]; then
    privileged rm -f "$command_link"
  fi
  printf '%s\n' 'Servomon agent uninstalled. Revoke its credentials in the dashboard as well.'
  exit 0
fi

if [ -z "$server" ]; then
  env_dir=$install_dir
  if [ "$restricted" = true ]; then env_dir=$state_dir; fi
  privileged test -f "$env_dir/.env" || fail '--server URL is required for a new install'
else
  case "$server" in http://*|https://*) ;; *) fail '--server must be an HTTP(S) URL';; esac
  # These values go into a dotenv file, not a shell script.
  case "$server" in *\"*|*\'*|*' '*|*'
'*) fail '--server contains unsupported whitespace or quotes';; esac
fi
if [ -n "$ca_cert" ]; then
  [ -f "$ca_cert" ] && [ -r "$ca_cert" ] || fail '--ca-cert must be a readable file'
  grep -q 'BEGIN CERTIFICATE' "$ca_cert" || fail '--ca-cert must contain a PEM certificate'
fi
[ -n "$name" ] || name=$(hostname | tr -d '\n' | tr -c 'A-Za-z0-9._-' '-')
case "$name" in ''|*[!A-Za-z0-9._-]*) fail '--name must contain only letters, numbers, dots, underscores, or dashes';; esac
case "$version" in latest|v[0-9]*.[0-9]*.[0-9]*) ;; *) fail '--version must be vX.Y.Z';; esac
[ "$(uname -s)" = Linux ] || fail 'Only Linux is supported'
case "$(uname -m)" in
  x86_64|amd64) arch=x86_64;;
  aarch64|arm64) arch=aarch64;;
  *) fail 'Unsupported CPU architecture (expected x86_64 or aarch64)';;
esac
for cmd in curl sha256sum systemctl getent; do command -v "$cmd" >/dev/null 2>&1 || fail "Required command not found: $cmd"; done
if [ "$version" = latest ]; then
  base=https://github.com/nirjan-dev/servomon/releases/latest/download
else
  base=https://github.com/nirjan-dev/servomon/releases/download/$version
fi
base=${SERVOMON_RELEASE_BASE_URL:-$base}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
asset=servomon-agent-linux-$arch
fetch() {
  case "$base" in
    /*) cp "$base/$1" "$tmp/$1";;
    *) curl --fail --show-error --location "$base/$1" --output "$tmp/$1";;
  esac
}
fetch "$asset"
fetch SHA256SUMS
# Select exactly this asset; never trust paths supplied by the manifest.
verify() {
  checksum=$(while read -r hash filename rest; do
    if [ "$filename" = "$1" ] && [ -z "$rest" ]; then printf '%s' "$hash"; fi
  done <"$tmp/SHA256SUMS")
  [ "${#checksum}" -eq 64 ] || fail "Missing or invalid checksum for $1"
  case "$checksum" in *[!0-9a-fA-F]*) fail 'Invalid SHA256 checksum';; esac
  printf '%s  %s\n' "$checksum" "$1" >"$tmp/checksum"
  (cd "$tmp" && sha256sum -c checksum) || fail 'Checksum verification failed; nothing installed'
}
verify "$asset"

if [ "$restricted" = true ]; then
  helper_asset=servomon-log-host-linux-$arch
  fetch "$helper_asset"
  verify "$helper_asset"
  chmod 755 "$tmp/$helper_asset"
  if [ ! -f "$protected_dir/install.json" ]; then
    useradd --system --user-group --home-dir "$state_dir" --no-create-home --shell /usr/sbin/nologin "$service_user"
    install -d -m 755 -o root -g root "$protected_dir"
    "$tmp/$helper_asset" configure "$(id -u "$service_user")" "$(id -g "$service_user")" "${server%/}"
  fi
  "$tmp/$helper_asset" check-install "$(id -u "$service_user")" "$(id -g "$service_user")" "$server"
  [ "$(id -u "$service_user")" -ne 0 ] &&
    [ "$(id -G "$service_user")" = "$(id -g "$service_user")" ] &&
    [ "$(id -gn "$service_user")" = "$restricted_user" ] ||
    fail 'Restricted account has unexpected identity or supplementary groups'
  if [ -S /run/docker.sock ] && as_service_user test -w /run/docker.sock; then
    fail 'Restricted account already has Docker socket access; remove that host permission before continuing'
  fi
  if as_service_user /usr/bin/journalctl --system --quiet -n 1 -o json --no-pager 2>/dev/null | grep -q .; then
    fail 'Restricted account already has system journal access; remove that host permission before continuing'
  fi
  install -d -m 755 -o root -g root "$install_dir" /usr/local/libexec
  install -d -m 700 -o "$service_user" -g "$restricted_user" "$state_dir"
  install -d -m 750 -o root -g "$restricted_user" "$protected_dir/docker" "$protected_dir/journal"
  install -m 755 -o root -g root "$tmp/$helper_asset" "$protected_helper.new"
  mv -T "$protected_helper.new" "$protected_helper"
  systemctl stop servomon-agent.service 2>/dev/null || :
  install -m 755 -o root -g root "$tmp/$asset" "$install_dir/servomon-agent.new"
  mv -T "$install_dir/servomon-agent.new" "$install_dir/servomon-agent"
  cert_line=''
  if [ -n "$ca_cert" ]; then install -m 644 -o root -g root "$ca_cert" "$install_dir/ca.crt"; fi
  if [ -f "$install_dir/ca.crt" ]; then cert_line="Environment=DENO_CERT=$install_dir/ca.crt"; fi
  if ! as_service_user test -f "$state_dir/.env"; then
    [ -n "$server" ] || fail 'Agent state has no enrollment configuration'
    (umask 077; printf 'SERVER_URL=%s\nNAME=%s\n' "${server%/}" "$name" >"$tmp/env")
    # The destination directory is collector-writable. Never copy there as root.
    as_service_user sh -c 'umask 077; cat > "$1"' sh "$state_dir/.env" <"$tmp/env"
  fi
  cat >"$tmp/restricted.service" <<EOF
[Unit]
Description=Servomon restricted monitoring agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$service_user
Group=$restricted_user
Environment=HOME=$state_dir
$cert_line
WorkingDirectory=$state_dir
ExecStart=$install_dir/servomon-agent
NoNewPrivileges=yes
CapabilityBoundingSet=
RestrictSUIDSGID=yes
ProtectSystem=strict
ReadWritePaths=$state_dir
InaccessiblePaths=-/run/docker.sock -/var/log/journal -/run/log/journal
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
  for kind in docker journal; do
    case "$kind" in
      docker) blocked='-/var/log/journal -/run/log/journal';;
      journal) blocked='-/run/docker.sock';;
    esac
    cat >"$tmp/exporter.service" <<EOF
[Unit]
Description=Servomon protected $kind log exporter

[Service]
Type=simple
ExecStart=$protected_helper serve $kind
RuntimeDirectory=servomon-logs-$kind
RuntimeDirectoryMode=0755
ProtectSystem=strict
ReadWritePaths=$protected_dir/$kind
InaccessiblePaths=$blocked
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
NoNewPrivileges=yes
CapabilityBoundingSet=CAP_DAC_READ_SEARCH CAP_CHOWN
RestrictAddressFamilies=AF_UNIX
UMask=0077
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
    install -m 644 -o root -g root "$tmp/exporter.service" "$exporter_prefix$kind.service"
  done
  install -m 644 -o root -g root "$tmp/restricted.service" "$unit"
  systemctl daemon-reload
  for service in servomon-agent.service servomon-log-exporter@docker.service servomon-log-exporter@journal.service; do
    overrides=$(systemctl show --property=DropInPaths --value "$service") ||
      fail "Cannot inspect systemd unit $service"
    [ -z "$overrides" ] ||
      fail "Restricted install cannot verify local unit overrides for $service; remove the overrides and rerun"
  done
  for kind in docker journal; do
    if systemctl is-active --quiet "servomon-log-exporter@$kind.service"; then systemctl restart "servomon-log-exporter@$kind.service"; fi
  done
  (cd "$state_dir" && if [ -n "$cert_line" ]; then
    as_service_user env "DENO_CERT=$install_dir/ca.crt" "$install_dir/servomon-agent" enroll
  else
    as_service_user "$install_dir/servomon-agent" enroll
  fi)
  if [ ! -e "$command_link" ] || [ "$(readlink "$command_link" 2>/dev/null)" = "$protected_helper" ]; then
    ln -sfn "$protected_helper" "$command_link"
  else
    fail "Refusing to replace existing $command_link"
  fi
  systemctl enable --now servomon-agent.service
  printf '%s\n' 'Restricted Servomon agent installed. Direct Docker metrics and actions are unavailable.' \
    'No broad system journal or Docker access was granted.' \
    'Use the verified release installer as host administrator to upgrade; restricted mode is preserved.'
  exit 0
fi
privileged install -d -m 700 -o "$service_user" "$install_dir"
if [ -n "$ca_cert" ]; then
  privileged install -m 644 "$ca_cert" "$install_dir/ca.crt"
fi
ca_environment=''
if privileged test -f "$install_dir/ca.crt"; then
  ca_environment='Environment=DENO_CERT=/opt/servomon-agent/ca.crt'
fi
# Replace the executable atomically; an active process can keep its old inode.
privileged install -m 755 "$tmp/$asset" "$install_dir/servomon-agent.new"
privileged mv "$install_dir/servomon-agent.new" "$install_dir/servomon-agent"
if ! privileged test -f "$install_dir/.env"; then
  (umask 077; printf 'SERVER_URL=%s\nNAME=%s\n' "${server%/}" "$name" >"$tmp/env")
  privileged install -m 600 -o "$service_user" "$tmp/env" "$install_dir/.env"
else
  printf '%s\n' 'Keeping existing .env and identity (including server URL and name).'
fi
# Rootful Docker gates its socket by group; grant that group to the unit only
# when the service user lacks it, and only for a real, non-root group (systemd
# refuses to start a unit naming an unknown group).
docker_socket=/var/run/docker.sock
docker_groups=''
docker_opt_out=''
if [ "$docker_access" = false ]; then docker_opt_out='# Servomon: do not grant Docker access'; fi
if [ -S "$docker_socket" ]; then
  socket_owner=$(stat -c %U "$docker_socket")
  socket_gid=$(stat -c %g "$docker_socket")
  socket_group=$(stat -c %G "$docker_socket")
  case " $(id -G "$service_user") " in
    *" $socket_gid "*) docker_has_access=true;;
    *) if [ "$socket_owner" = "$service_user" ]; then docker_has_access=true; else docker_has_access=false; fi;;
  esac
  if [ "$docker_has_access" = true ]; then
    :
  elif [ "$docker_access" = false ]; then
    printf '%s\n' "Not granting Docker socket access (--no-docker-access); containers on $docker_socket will not be reported." >&2
  elif [ "$socket_gid" -eq 0 ] || ! getent group "$socket_group" >/dev/null 2>&1; then
    printf '%s\n' "Docker socket $docker_socket is owned by $socket_owner:$socket_group; not granting it automatically. Containers will not be reported until $service_user can access it." >&2
  else
    case "$socket_group" in
      *[!A-Za-z0-9._-]*) printf '%s\n' "Docker socket group '$socket_group' has an unsupported name; not granting it automatically." >&2;;
      *)
        docker_groups="SupplementaryGroups=$socket_group"
        printf '%s\n' \
          "NOTICE: granting servomon-agent the '$socket_group' group so it can read $docker_socket." \
          'Docker socket access is root-equivalent on this host: whoever controls the agent process can control the host.' \
          'Re-run the installer with --no-docker-access to opt out.' >&2
        ;;
    esac
  fi
fi
cat >"$tmp/service" <<EOF
[Unit]
Description=Servomon monitoring agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$service_user
Environment=HOME=$service_home
$ca_environment
$docker_groups
$docker_opt_out
WorkingDirectory=/opt/servomon-agent
ExecStart=/opt/servomon-agent/servomon-agent
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
privileged install -m 644 "$tmp/service" "$unit"
privileged systemctl daemon-reload
# Stop an existing agent before enrollment/upgrade to avoid duplicate sockets.
privileged systemctl stop servomon-agent.service
(cd "$install_dir" && if [ -n "$ca_environment" ]; then
  as_service_user env DENO_CERT="$install_dir/ca.crt" ./servomon-agent enroll
else
  as_service_user ./servomon-agent enroll
fi)
privileged systemctl enable --now servomon-agent.service
# Put `servomon-agent upgrade|uninstall` on PATH; never replace someone else's file.
if [ -d "${command_link%/*}" ] && { [ ! -e "$command_link" ] || [ -L "$command_link" ]; }; then
  privileged ln -sfn "$install_dir/servomon-agent" "$command_link"
fi
printf '%s\n' 'Servomon agent installed. Follow logs with:' 'journalctl -u servomon-agent -f' \
  'Upgrade later with: servomon-agent upgrade' 'Remove with: servomon-agent uninstall'
