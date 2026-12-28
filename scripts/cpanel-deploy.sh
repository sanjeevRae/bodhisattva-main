#!/bin/bash
# cPanel Git deployment for Bodhisattva.
# Runs from the repository root after "Deploy HEAD Commit".
# Order matters on this host: installs first, shared-package copy last,
# migrate, then restart. See docs/CPANEL_DEPLOYMENT.md.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Activate the cPanel Node virtualenv for this app if it exists.
# App root is <repo>/server, so the venv lives under
# ~/nodevenv/<repo-folder>/server/<node-version>/.
REPO_NAME="$(basename "$REPO_ROOT")"
for activate in "$HOME"/nodevenv/"$REPO_NAME"/server/*/bin/activate; do
  if [ -f "$activate" ]; then
    # shellcheck disable=SC1090
    source "$activate"
    break
  fi
done

echo "Node: $(node --version)"
echo "npm: $(npm --version)"

# Frontend (repository root). Plain npm install on this host always acts
# on the Node app root, so always use --prefix for other folders.
npm install --prefix "$REPO_ROOT" --include=dev
npm --prefix "$REPO_ROOT" run build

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
