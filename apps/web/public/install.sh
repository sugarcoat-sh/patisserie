#!/bin/sh
# Installs a Patisserie server on this computer (Linux or macOS), for your account, from the same
# local environment the desktop app installs: Node.js, meshd and the orchestrator, plus the agents
# picked. Settings → Run a server elsewhere, in the app, gives the command with your account in it:
#
#   curl -fsSL https://patisserie.sugarcoat.sh/install.sh | sh -s -- --account npub1… --relays wss://…
#
# Options:
#   --account <npub>       your account (Settings → Account). Required
#   --relays <urls>        comma separated. Required
#   --name <name>          what the app calls it (this computer's name)
#   --agents <list>        some of claude,codex,pi (all of them)
#   --runtime <runtime>    docker: each thread in its own container, seeing only its folder (needs
#                          Docker). host: threads run as you, with your access (the default)
#   --folder <path>        where threads work, and all their folders are under (your home folder)
#   --no-service           don't start it, or set it up to start with the computer: run.sh does
#
# Run it again to update, or to change these. It installs into ~/.local/share/patisserie
# (PATISSERIE_DIR) and, on Linux with systemd, runs as a user service, patisserie.service. Adopt
# it in the app (Settings → Servers) once it shows there: check its code against the logs.
set -eu

# All in a function, run once it's all read: piped into sh, anything reading stdin would eat the script
main() {

FEED="${PATISSERIE_FEED:-https://patisserie.sugarcoat.sh/environment}"
DIR="${PATISSERIE_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/patisserie}"

account=""
relays=""
name="$(hostname 2>/dev/null || echo server)"
agents="claude,codex,pi"
runtime="host"
folder="$HOME"
service=1

fail() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
step() { printf '\n\033[1m▸ %s\033[0m\n' "$*"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --account) account="${2:-}"; shift 2 ;;
    --relays) relays="${2:-}"; shift 2 ;;
    --name) name="${2:-}"; shift 2 ;;
    --agents) agents="${2:-}"; shift 2 ;;
    --runtime) runtime="${2:-}"; shift 2 ;;
    --folder) folder="${2:-}"; shift 2 ;;
    --no-service) service=0; shift ;;
    -h|--help) sed -n '2,22p' "$0" 2>/dev/null || echo "See https://patisserie.sugarcoat.sh/install.sh"; exit 0 ;;
    *) fail "Unknown option: $1 (--help lists them)" ;;
  esac
done

[ -n "$account" ] || fail "--account is required: your account ID, from Settings → Account in the app"
echo "$account" | grep -Eq '^(npub1[02-9ac-hj-np-z]{58}|[0-9a-f]{64})$' || fail "--account isn't an account ID (npub1…): copy it from Settings → Account"
[ -n "$relays" ] || fail "--relays is required: the relays in Settings → Account"
case "$runtime" in docker|host) ;; *) fail "--runtime is docker or host, not $runtime" ;; esac
for agent in $(echo "$agents" | tr ',' ' '); do
  case "$agent" in claude|codex|pi) ;; *) fail "--agents takes claude, codex and pi, not $agent" ;; esac
done
case "$folder" in "~") folder="$HOME" ;; "~/"*) folder="$HOME/${folder#\~/}" ;; esac
[ -d "$folder" ] || fail "There's no folder $folder"
folder="$(cd "$folder" && pwd)"

command -v curl >/dev/null || fail "This needs curl"
command -v tar >/dev/null || fail "This needs tar"
if [ "$runtime" = docker ]; then
  command -v docker >/dev/null || fail "--runtime docker needs Docker (or use --runtime host)"
  docker info >/dev/null 2>&1 || fail "Docker isn't running, or you can't use it (are you in the docker group?)"
fi

case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) fail "Linux or macOS only" ;; esac
case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) fail "Unsupported processor: $(uname -m)" ;; esac
platform="$os-$arch"

sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
download() { curl -fL --progress-bar -o "$2" "$1" || fail "Couldn't download $1"; }

mkdir -p "$DIR"
chmod 700 "$DIR"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

step "Looking for the latest environment"
curl -fsSL -o "$tmp/manifest.json" "$FEED/manifest.json" || fail "Couldn't reach $FEED"

# Node.js first, then it reads the manifest. Until then, from its layout (tools/environment.mjs
# writes it, two spaces deep): "<platform>": { "url": …, "sha256": … }
node_url="$(awk -v key="\"$platform\": {" 'index($0, key) { found = 1; next } found && /"url"/ { sub(/.*"url": "/, ""); sub(/".*/, ""); print; exit }' "$tmp/manifest.json")"
node_sha="$(awk -v key="\"$platform\": {" 'index($0, key) { found = 1; next } found && /"sha256"/ { sub(/.*"sha256": "/, ""); sub(/".*/, ""); print; exit }' "$tmp/manifest.json")"
[ -n "$node_url" ] && [ -n "$node_sha" ] || fail "The environment has no Node.js for $platform"

NODE="$DIR/node/bin/node"
if [ ! -x "$NODE" ] || [ "$(cat "$DIR/node/.source" 2>/dev/null)" != "$node_url" ]; then
  step "Node.js"
  download "$node_url" "$tmp/node.tar.gz"
  [ "$(sha256 "$tmp/node.tar.gz")" = "$node_sha" ] || fail "Node.js didn't match its checksum"
  rm -rf "$DIR/node"
  mkdir -p "$DIR/node"
  tar -xzf "$tmp/node.tar.gz" -C "$DIR/node" --strip-components=1
  echo "$node_url" > "$DIR/node/.source"
fi
export PATH="$DIR/node/bin:$PATH"
npm() { "$NODE" "$DIR/node/lib/node_modules/npm/bin/npm-cli.js" --no-audit --no-fund --loglevel=error "$@"; }
manifest() { "$NODE" -e "const m = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')); console.log($1)" "$tmp/manifest.json"; }

version="$(manifest 'm.version')"
if [ "$(cat "$DIR/package/.version" 2>/dev/null)" != "$version" ]; then
  step "The environment, $version"
  download "$FEED/$(manifest 'm.package.url')" "$tmp/package.tgz"
  [ "$(sha256 "$tmp/package.tgz")" = "$(manifest 'm.package.sha256')" ] || fail "The environment didn't match its checksum"
  rm -rf "$DIR/package"
  tar -xzf "$tmp/package.tgz" -C "$DIR"
  (cd "$DIR/package" && npm install --omit=dev --no-package-lock)
  echo "$version" > "$DIR/package/.version"
fi

step "Agents: $agents"
mkdir -p "$DIR/harnesses"
[ -f "$DIR/harnesses/package.json" ] || echo '{ "private": true }' > "$DIR/harnesses/package.json"
packages="$("$NODE" -e "const m = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')); console.log(process.argv[2].split(',').flatMap((id) => m.harnesses[id] ?? []).join(' '))" "$tmp/manifest.json" "$agents")"
# shellcheck disable=SC2086
(cd "$DIR/harnesses" && npm install $packages)

step "Settings"
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
{
  echo "# Written by install.sh: run it again to change these"
  echo "MESHD_ACCOUNT=$(quote "$account")"
  echo "MESHD_RELAYS=$(quote "$relays")"
  echo "MESHD_NAME=$(quote "$name")"
  echo "MESHD_WORKSPACE=$(quote "$folder")"
  echo "MESHD_HARNESSES=$(quote "$agents")"
  echo "MESHD_RUNTIME=$runtime"
  echo "MESHD_STATE_DIR=$(quote "$DIR/state")"
  echo "MESHD_HARNESS_DIR=$(quote "$DIR/harnesses")"
  echo "MESHD_RUNTIME_OWNER=patisserie-server"
  echo "MESHD_SUSPEND_CHILDREN=1"
  echo "MESHD_SSH=0"
  # Tagged with the environment's version, so an update builds the thread image again
  echo "MESHD_CHILD_IMAGE=patisserie/node:server-$version"
  echo "MESHD_IMAGE_CONTEXT=$(quote "$DIR/package/image")"
  if [ "$runtime" = docker ]; then
    # Codex's sign-in, shared by the thread containers: this server's own, not yours
    echo "CODEX_HOME=$(quote "$DIR/codex")"
    echo "MESHD_CHILD_VOLUMES=$(quote "patisserie-harnesses:/opt/harnesses,$DIR/codex:/root/.codex")"
  fi
  echo "PATH=$(quote "$DIR/node/bin:$DIR/harnesses/node_modules/.bin:$PATH")"
} > "$DIR/server.env"
chmod 600 "$DIR/server.env"
if [ "$runtime" = docker ]; then mkdir -p "$DIR/codex" && chmod 700 "$DIR/codex"; fi

cat > "$DIR/run.sh" <<EOF
#!/bin/sh
# Runs the server in the foreground (the service runs this). Settings: server.env
set -a
. "$DIR/server.env"
set +a
cd "\$MESHD_WORKSPACE"
exec "$NODE" "$DIR/package/orchestrator.mjs"
EOF
chmod 755 "$DIR/run.sh"

if [ "$service" = 1 ] && [ "$os" = linux ] && command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
  step "Service"
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/patisserie.service" <<EOF
[Unit]
Description=Patisserie server ($name)
After=network-online.target

[Service]
ExecStart=$DIR/run.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable patisserie.service >/dev/null 2>&1
  systemctl --user restart patisserie.service
  printf '\n\033[32m✓ %s is running.\033[0m Adopt it in the app (Settings → Servers): its code is in\n' "$name"
  echo "    journalctl --user -u patisserie -n 30"
  if command -v loginctl >/dev/null && [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != yes ]; then
    echo "  To keep it running when you're logged out (and start it at boot):"
    echo "    sudo loginctl enable-linger $(id -un)"
  fi
else
  printf '\n\033[32m✓ Installed.\033[0m Start it (and keep it running) with:\n'
  echo "    $DIR/run.sh"
  echo "  then adopt it in the app (Settings → Servers): check its code against what it prints."
fi
}

main "$@"
