#!/usr/bin/env bash
# crewmux-dev installer / updater for Linux and WSL.
#   git clone https://github.com/bradforts/crewmux-dev.git ~/.crewmux-dev && bash ~/.crewmux-dev/install.sh
# Re-run it any time to update.
set -euo pipefail

REPO_URL="${CREWMUX_DEV_REPO:-https://github.com/bradforts/crewmux-dev.git}"
SCRIPT_PATH="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
if [ -n "$SCRIPT_PATH" ] && [ -f "$SCRIPT_PATH" ]; then
  SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
fi
if [ -n "${CREWMUX_DEV_DIR:-}" ]; then
  DIR="$CREWMUX_DEV_DIR"
elif [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/package.json" ] && [ -d "$SCRIPT_DIR/.git" ]; then
  DIR="$SCRIPT_DIR"
else
  DIR="$HOME/.crewmux-dev"
fi
BIN_NAME="crewmux-dev"
ORIG_PATH="$PATH"

red()    { printf '\033[31m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }
green()  { printf '\033[32m%s\033[0m\n' "$*"; }
step()   { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die()    { red "ERROR: $*"; exit 1; }

can_write_dir() {
  local d="$1"
  while [ ! -e "$d" ] && [ "$d" != "/" ]; do
    d="$(dirname "$d")"
  done
  [ -w "$d" ]
}

step "Checking the system"
[ "$(uname -s)" = "Linux" ] || die "crewmux-dev needs Linux or WSL (found $(uname -s))."

NODE="$(command -v node || true)"
[ -n "$NODE" ] || die "Node.js not found. Install it inside Linux/WSL:
  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
  source ~/.bashrc && nvm install 22"
case "$NODE" in
  /mnt/*) die "You are using the WINDOWS Node.js ($NODE). Install Node inside WSL:
  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
  source ~/.bashrc && nvm install 22
then open a new terminal and run this installer again." ;;
esac
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || die "Node.js >= 22 required (found $(node -v)). Run: nvm install 22"
green "node $(node -v) at $NODE"

command -v git >/dev/null || die "git not found. Run: sudo apt install -y git"
command -v tmux >/dev/null || die "tmux not found — crewmux-dev needs tmux >= 3.2. Run: sudo apt install -y tmux"
TMUX_VER="$(tmux -V 2>/dev/null | sed -E 's/[^0-9]*([0-9]+\.[0-9]+).*/\1/' || true)"
if [ -n "$TMUX_VER" ]; then
  TMUX_MAJ="${TMUX_VER%%.*}"
  TMUX_MIN="${TMUX_VER#*.}"
  if [ "$TMUX_MAJ" -lt 3 ] || { [ "$TMUX_MAJ" -eq 3 ] && [ "$TMUX_MIN" -lt 2 ]; }; then
    yellow "WARNING: tmux >= 3.2 recommended (found $(tmux -V))."
  else
    green "$(tmux -V)"
  fi
fi

MISSING_BUILD=()
for t in make g++ python3; do
  command -v "$t" >/dev/null || MISSING_BUILD+=("$t")
done
if [ "${#MISSING_BUILD[@]}" -gt 0 ]; then
  yellow "WARNING: missing build tools (${MISSING_BUILD[*]}) — building better-sqlite3 may fail. Install: sudo apt install -y build-essential python3"
fi

GLOBAL_BIN="$(npm prefix -g)/bin"
if can_write_dir "$GLOBAL_BIN"; then
  BIN_DIR="$GLOBAL_BIN"
  NPM_GLOBAL_PREFIX=""
else
  BIN_DIR="$HOME/.local/bin"
  NPM_GLOBAL_PREFIX="$HOME/.local"
  yellow "Note: $GLOBAL_BIN is not writable; installing commands to $BIN_DIR instead."
fi
mkdir -p "$BIN_DIR"
export PATH="$BIN_DIR:$PATH"

if ! command -v pnpm >/dev/null; then
  step "Installing pnpm"
  if [ -n "$NPM_GLOBAL_PREFIX" ]; then
    npm i --prefix "$NPM_GLOBAL_PREFIX" -g --allow-scripts=pnpm pnpm
  else
    npm i -g --allow-scripts=pnpm pnpm
  fi
  hash -r
  command -v pnpm >/dev/null || die "pnpm installed but not on PATH. Open a new terminal and run this installer again."
fi
green "pnpm $(pnpm -v)"

step "Getting the source into $DIR"
if [ -d "$DIR/.git" ]; then
  if [ -z "$(git -C "$DIR" status --porcelain)" ]; then
    git -C "$DIR" pull --ff-only
  else
    yellow "Skipping git pull in $DIR (working tree has local changes)."
  fi
else
  git clone "$REPO_URL" "$DIR"
fi

step "Installing dependencies and building"
cd "$DIR"
pnpm install --frozen-lockfile
pnpm build
[ -f "$DIR/dist/cli.js" ] || die "build finished but dist/cli.js is missing."
chmod +x "$DIR/dist/cli.js"

step "Linking commands into $BIN_DIR"
ln -sf "$DIR/dist/cli.js" "$BIN_DIR/$BIN_NAME"
if [ -f "$DIR/scripts/agy-crewmux" ]; then
  chmod +x "$DIR/scripts/agy-crewmux"
  ln -sf "$DIR/scripts/agy-crewmux" "$BIN_DIR/agy-crewmux"
fi
hash -r

step "Checking agent CLIs"
FOUND_AGENTS=()
for cli in agy claude codex grok; do
  command -v "$cli" >/dev/null && FOUND_AGENTS+=("$cli")
done
if [ "${#FOUND_AGENTS[@]}" -gt 0 ]; then
  green "Detected agent CLIs: ${FOUND_AGENTS[*]}"
else
  yellow "No agent CLI detected on PATH yet (agy, claude, codex, grok)."
fi
if ! command -v agy >/dev/null; then
  yellow "Default roles use 'agy' (Antigravity CLI). Either install 'agy' and run 'agy login',"
  yellow "or initialize a project with another agent:  $BIN_NAME init --agent claude"
fi

case ":$ORIG_PATH:" in
  *":$BIN_DIR:"*)
    green "Done! Try:  $BIN_NAME help"
    ;;
  *)
    yellow "Linked to $BIN_DIR/$BIN_NAME, but $BIN_DIR is not on your PATH."
    echo "Add it:  echo 'export PATH=\"$BIN_DIR:\$PATH\"' >> ~/.bashrc && source ~/.bashrc"
    ;;
esac
