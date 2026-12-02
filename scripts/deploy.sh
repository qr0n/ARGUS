#!/usr/bin/env bash

# ==========================================
# ARGUS Deployment Script
# ==========================================
# Builds the frontend here and ships it plus the backend to the EC2 server.
# Run from the repository root.
#
# - Deploys only what is committed to git. Secrets and private data on this
#   machine (.env, TLS keys, roles.json, face photos, logs) are never copied;
#   the server keeps its own.
# - Refuses to connect unless the server's SSH host key is already known, so a
#   spoofed server can't receive the code or the deploy session.
# - Starts the backend in production mode with the server's backend/.env, and
#   fails the deploy if it doesn't come up.
#
# Settings can be overridden with environment variables:
#   ARGUS_SSH_KEY, ARGUS_EC2_USER, ARGUS_EC2_HOST, ARGUS_REMOTE_DIR

set -euo pipefail

SSH_KEY="${ARGUS_SSH_KEY:-$HOME/.ssh/login-test.pem}"
EC2_USER="${ARGUS_EC2_USER:-ubuntu}"
EC2_HOST="${ARGUS_EC2_HOST:-ec2-98-82-120-108.compute-1.amazonaws.com}"
REMOTE_DIR="${ARGUS_REMOTE_DIR:-/home/$EC2_USER/ARGUS-deploy}"
TARGET="$EC2_USER@$EC2_HOST"

SSH_OPTS=(-i "$SSH_KEY" -o StrictHostKeyChecking=yes -o BatchMode=yes)
RSYNC_RSH="ssh$(printf ' %q' "${SSH_OPTS[@]}")"

fail() { echo "❌ $*" >&2; exit 1; }

# --- Preflight -----------------------------------------------------------------
[ -f scripts/deploy.sh ] || fail "Run this script from the repository root."
[ -f "$SSH_KEY" ] || fail "SSH key not found: $SSH_KEY (set ARGUS_SSH_KEY)."

if ! ssh-keygen -F "$EC2_HOST" >/dev/null 2>&1; then
    fail "The host key for $EC2_HOST is not in ~/.ssh/known_hosts.
   Verify it before trusting it: in the AWS console, open the instance >
   Actions > Monitor and troubleshoot > Get system log, and compare the
   'BEGIN SSH HOST KEY FINGERPRINTS' block with:
       ssh-keyscan $EC2_HOST 2>/dev/null | ssh-keygen -lf -
   If they match, add it:
       ssh-keyscan $EC2_HOST >> ~/.ssh/known_hosts"
fi

if [ -n "$(git status --porcelain -- backend frontend)" ]; then
    fail "backend/ or frontend/ has uncommitted changes. Commit or stash them first:
   the deploy must match what's in git."
fi

echo "🚀 Deploying ARGUS $(git rev-parse --short HEAD) to $EC2_HOST..."

# --- 1. Build frontend ---------------------------------------------------------
echo "📦 Building React frontend..."
(cd frontend && npm ci && npm run build)

# --- 2. Transfer files ---------------------------------------------------------
echo "📂 Transferring files..."
ssh "${SSH_OPTS[@]}" "$TARGET" "mkdir -p $(printf %q "$REMOTE_DIR")/frontend/dist $(printf %q "$REMOTE_DIR")/backend"

echo "Uploading frontend..."
rsync -az --delete -e "$RSYNC_RSH" frontend/dist/ "$TARGET:$REMOTE_DIR/frontend/dist/"

echo "Uploading backend (committed files only)..."
git ls-files -z -- backend | rsync -az --from0 --files-from=- -e "$RSYNC_RSH" ./ "$TARGET:$REMOTE_DIR/"

# --- 3. Install and restart on the server -------------------------------------
echo "⚙️  Installing and restarting on the server..."
ssh "${SSH_OPTS[@]}" "$TARGET" "REMOTE_DIR=$(printf %q "$REMOTE_DIR") bash -s" << 'REMOTE_SCRIPT'
set -euo pipefail
fail() { echo "❌ $*" >&2; exit 1; }

# --- Frontend (nginx) ---
sudo mkdir -p /var/www/argus/dist
sudo rsync -a --delete "$REMOTE_DIR/frontend/dist/" /var/www/argus/dist/
sudo chown -R www-data:www-data /var/www/argus/dist
sudo nginx -t
sudo systemctl reload nginx

# --- Backend (Node.js under PM2) ---
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

cd "$REMOTE_DIR/backend"

node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' \
    || fail "Node.js $(node -v) is too old; the backend needs 24 or newer. Re-run scripts/init-ec2.sh on the server to upgrade."
[ -f .env ] || fail "$REMOTE_DIR/backend/.env is missing. Create it on the server from .env.example."
[ -f cert.pem ] && [ -f key.pem ] || fail "Backend TLS certificate missing. Run 'npm run setup' in $REMOTE_DIR/backend."
command -v pm2 >/dev/null || fail "PM2 is not installed. Run scripts/init-ec2.sh on the server first."

echo "Installing backend dependencies..."
npm ci --omit=dev

# Recreate the process so the production environment always applies
# (a plain restart would keep the old environment).
echo "Restarting backend via PM2..."
pm2 delete argus-server >/dev/null 2>&1 || true
NODE_ENV=production pm2 start server.js --name argus-server --node-args="--env-file=.env"

echo "Waiting for the backend to answer..."
for _ in $(seq 1 15); do
    if curl -fsk -o /dev/null https://localhost:3000/auth/providers; then
        pm2 save
        echo "Backend is up."
        exit 0
    fi
    sleep 1
done
pm2 logs argus-server --lines 40 --nostream || true
fail "The backend did not start. See the log above."
REMOTE_SCRIPT

echo "✅ Deployment complete! ARGUS $(git rev-parse --short HEAD) is running on $EC2_HOST."
