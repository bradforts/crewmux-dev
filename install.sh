#!/usr/bin/env bash
# crewmux-dev installer / updater for Linux and WSL.
#   git clone https://github.com/bradforts/crewmux-dev.git ~/.crewmux-dev && bash ~/.crewmux-dev/install.sh
# Re-run it any time to update.
set -euo pipefail

REPO_URL="${CREWMUX_DEV_REPO:-https://github.com/bradforts/crewmux-dev.git}"
DIR="${CREWMUX_DEV_DIR:-$HOME/.crewmux-dev}"
BIN_NAME="crewmux-dev"

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
step()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die()   { red "ERROR: $*"; exit 1; }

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
command -v tmux >/dev/null || red "WARNING: tmux not found — crewmux-dev needs it to run. Install: sudo apt install -y tmux"
for t in make g++ python3; do
  command -v "$t" >/dev/null || red "WARNING: '$t' not found — building better-sqlite3 may fail. Install: sudo apt install -y build-essential python3"
done

if ! command -v pnpm >/dev/null; then
  step "Installing pnpm"
  npm i -g --allow-scripts=pnpm pnpm
  hash -r
  command -v pnpm >/dev/null || die "pnpm installed but not on PATH. Open a new terminal and run this installer again."
fi
green "pnpm $(pnpm -v)"

step "Getting the source into $DIR"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" pull --ff-only
else
  git clone "$REPO_URL" "$DIR"
fi

step "Installing dependencies and building"
cd "$DIR"
pnpm install --frozen-lockfile
pnpm build
[ -f "$DIR/dist/cli.js" ] || die "build finished but dist/cli.js is missing."
chmod +x "$DIR/dist/cli.js"

step "Linking the '$BIN_NAME' command"
GLOBAL_BIN="$(npm prefix -g)/bin"
mkdir -p "$GLOBAL_BIN"
ln -sf "$DIR/dist/cli.js" "$GLOBAL_BIN/$BIN_NAME"
if [ -f "$DIR/scripts/agy-crewmux" ]; then
  chmod +x "$DIR/scripts/agy-crewmux"
  ln -sf "$DIR/scripts/agy-crewmux" "$GLOBAL_BIN/agy-crewmux"
fi
hash -r

if command -v "$BIN_NAME" >/dev/null; then
  green "Done! Try:  $BIN_NAME help"
else
  red "Linked to $GLOBAL_BIN/$BIN_NAME, but that folder is not on your PATH."
  echo "Add it:  echo 'export PATH=\"$GLOBAL_BIN:\$PATH\"' >> ~/.bashrc && source ~/.bashrc"
fi
