#!/bin/bash
# cPanel Git deployment for Bodhisattva.
# Runs from the repository root after "Deploy HEAD Commit".
# Order matters on this host: installs first, shared-package copy last,
# migrate, then restart. See docs/CPANEL_DEPLOYMENT.md.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# cPanel's Git deploy task runs under a virtual-memory limit where Node's
# Wasm cannot allocate, so the vite build OOMs there while the same build
# succeeds in Terminal/cron (learned live 2026-12-28; `at` is also blocked
# from deploy: cannot set egid). Hand the real work to a per-minute cron
# watcher via a flag file, and wait for its result so Deploy HEAD still
# reports success/failure. Direct CLI use: BODHI_DEPLOY_CHILD=1 bash
# scripts/cpanel-deploy.sh
if [ "${BODHI_DEPLOY_CHILD:-}" != "1" ]; then
  LOG="$HOME/.bodhisattva-deploy.log"
  DONE="$HOME/.bodhisattva-deploy.done"
  FLAG="$HOME/.bodhisattva-deploy.flag"
  CRON_LINE="* * * * * test -f $FLAG && rm -f $FLAG && { BODHI_DEPLOY_CHILD=1 /bin/bash $REPO_ROOT/scripts/cpanel-deploy.sh > $LOG 2>&1; echo \$? > $DONE; }"
  # Best-effort only: crontab is permission-denied inside the deploy task,
  # so the watcher is installed once from Terminal. Never fail here.
  if ! crontab -l 2>/dev/null | grep -qF ".bodhisattva-deploy.flag"; then
    (crontab -l 2>/dev/null; echo "$CRON_LINE") | crontab - 2>/dev/null || true
  fi
  rm -f "$DONE"
  touch "$FLAG"
  echo "Handing deploy to cron watcher; log: $LOG"
  for _ in $(seq 1 120); do
    [ -f "$DONE" ] && break
    sleep 10
  done
  if [ ! -f "$DONE" ]; then
    echo "Deploy timed out waiting for cron watcher; see $LOG"
    tail -50 "$LOG" 2>/dev/null || true
    exit 1
  fi
  tail -100 "$LOG"
  exit "$(cat "$DONE")"
fi

# Activate the cPanel Node virtualenv for this app if it exists.
# App root is <repo>/server, so the venv lives under
# ~/nodevenv/<repo-folder>/server/<node-version>/.
REPO_NAME="$(basename "$REPO_ROOT")"
for activate in "$HOME"/nodevenv/"$REPO_NAME"/server/*/bin/activate; do
  if [ -f "$activate" ]; then
    # cPanel's activate script references CL_VIRTUAL_ENV unguarded, which
    # aborts under set -u (learned live 2026-12-28).
    export CL_VIRTUAL_ENV="${CL_VIRTUAL_ENV:-}"
    set +u
    # shellcheck disable=SC1090
    source "$activate"
    set -u
    break
  fi
done

# The nodevenv node wrapper can point at a missing /usr/bin/node on this
# host; fall back to the real alt-nodejs binary when node does not run.
if ! node --version >/dev/null 2>&1; then
  for alt in /opt/alt/alt-nodejs22/root/usr/bin /opt/alt/alt-nodejs*/root/usr/bin; do
    if [ -x "$alt/node" ]; then
      export PATH="$alt:$PATH"
      break
    fi
  done
fi

echo "Node: $(node --version)"
echo "npm: $(npm --version)"

# Frontend (repository root). Plain npm install on this host always acts
# on the Node app root, so always use --prefix for other folders.
npm install --prefix "$REPO_ROOT" --include=dev
# Windows-made lockfile lacks Linux native binaries; plain install prunes
# them and vite build fails (learned live 2026-12-28). Restore them.
npm install --prefix "$REPO_ROOT" --no-save --include=dev \
  lightningcss-linux-x64-gnu@1.30.1 \
  @tailwindcss/oxide-linux-x64-gnu@4.1.12 \
  @rollup/rollup-linux-x64-gnu@4.62.4 \
  @esbuild/linux-x64@0.25.12
# cPanel deploy runs under tighter virtual-memory limits than Terminal and
# Node's Wasm (undici llhttp, rollup parseAst) OOMs allocating (2026-12-28).
# Raise the shell limits where allowed, cap the heap, and disable the
# experimental fetch/undici Wasm path for the build.
ulimit -v unlimited 2>/dev/null || true
ulimit -m unlimited 2>/dev/null || true
NODE_OPTIONS="--max-old-space-size=512 --no-experimental-fetch" npm --prefix "$REPO_ROOT" run build

# Shared package.
npm install --prefix "$REPO_ROOT/shared" --include=dev
npm --prefix "$REPO_ROOT/shared" run build

# Server.
cd "$REPO_ROOT/server"
npm install --include=dev

# npm resolves file:../shared relative to the nodevenv tree on this host
# and leaves a broken link. Copy the built shared package in, after every
# install, or the app crashes at boot.
rm -rf node_modules/@bodhisattva/shared
mkdir -p node_modules/@bodhisattva/shared
cp ../shared/package.json node_modules/@bodhisattva/shared/
cp -r ../shared/dist node_modules/@bodhisattva/shared/

npm run build

# Migrations with plain node: npm run db:migrate needs tsx, absent on cPanel.
node dist/database/migrate.js

# Restart Passenger.
mkdir -p tmp
touch tmp/restart.txt

echo "Bodhisattva cPanel deploy complete."
