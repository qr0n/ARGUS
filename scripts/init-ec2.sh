#!/usr/bin/env bash
# init-ec2.sh
# One-time setup of a fresh Ubuntu EC2 instance for ARGUS: Node.js, PM2, nginx
# and TLS certificates. It does not install the app itself: after this, create
# the backend's .env on the server, then run scripts/deploy.sh from your machine.
#
# Usage (as the normal login user, not root; it asks for sudo when needed):
#   bash init-ec2.sh

set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
    echo "❌ Run this as your normal user (e.g. ubuntu), not with sudo: PM2 must run as that user." >&2
    exit 1
fi

APP_DIR="${ARGUS_REMOTE_DIR:-$HOME/ARGUS-deploy}"
NGINX_TLS_DIR=/etc/ssl/argus

echo "🚀 Starting ARGUS EC2 Initialization..."

# 1. System packages
echo "📦 Installing system dependencies (nginx, redis, curl, rsync, openssl)..."
sudo apt-get update -y
sudo apt-get install -y nginx redis-server curl rsync openssl ca-certificates

# 2. Node.js 24, the same major version as development and CI. Re-running this
#    script also upgrades an older install (and picks up Node security releases).
echo "🟢 Installing Node.js 24.x..."
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' \
    || { echo "❌ Node.js $(node -v) is too old; need 24 or newer." >&2; exit 1; }

# 3. PM2, started on boot as this user
echo "🛠 Installing PM2..."
sudo npm install -g pm2
sudo env PATH="$PATH" pm2 startup systemd -u "$USER" --hp "$HOME"

# 4. TLS certificates (self-signed)
#    - nginx: the certificate browsers and phones see. Kept outside the web
#      root, key readable by root only. Replace with a real certificate
#      (e.g. Let's Encrypt) when the server has a domain name.
#    - backend: only nginx talks to it, over loopback.
echo "🔐 Generating self-signed TLS certificates..."
sudo mkdir -p "$NGINX_TLS_DIR"
if [ ! -f "$NGINX_TLS_DIR/key.pem" ]; then
    sudo openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
        -keyout "$NGINX_TLS_DIR/key.pem" -out "$NGINX_TLS_DIR/cert.pem" \
        -subj "/CN=argus-server"
fi
sudo chmod 600 "$NGINX_TLS_DIR/key.pem"

mkdir -p "$APP_DIR/backend"
if [ ! -f "$APP_DIR/backend/key.pem" ]; then
    openssl req -x509 -nodes -days 825 -newkey rsa:2048 \
        -keyout "$APP_DIR/backend/key.pem" -out "$APP_DIR/backend/cert.pem" \
        -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
fi
chmod 600 "$APP_DIR/backend/key.pem"

# 5. Redis: session store, so people stay signed in across restarts and deploys.
#    Listens on this machine only and requires a password, because sessions
#    hold who is signed in. The password goes straight into the backend's .env.
echo "🗄  Configuring Redis..."
ENV_FILE="$APP_DIR/backend/.env"
sudo sed -i 's/^bind .*/bind 127.0.0.1 -::1/' /etc/redis/redis.conf
sudo sed -i 's/^protected-mode .*/protected-mode yes/' /etc/redis/redis.conf
if ! grep -q '^ARGUS_REDIS_URL=' "$ENV_FILE" 2>/dev/null; then
    REDIS_PASSWORD="$(openssl rand -hex 32)"
    sudo sed -i '/^requirepass /d' /etc/redis/redis.conf
    echo "requirepass $REDIS_PASSWORD" | sudo tee -a /etc/redis/redis.conf > /dev/null
    (umask 077; echo "ARGUS_REDIS_URL=redis://:$REDIS_PASSWORD@127.0.0.1:6379" >> "$ENV_FILE")
fi
chmod 600 "$ENV_FILE"
sudo systemctl enable redis-server
sudo systemctl restart redis-server
REDISCLI_AUTH="$(sed -n 's|^ARGUS_REDIS_URL=redis://:\([^@]*\)@.*|\1|p' "$ENV_FILE")" redis-cli -h 127.0.0.1 ping | grep -q PONG \
    || { echo "❌ Redis is not answering with the password in $ENV_FILE." >&2; exit 1; }

# 6. nginx: serves the dashboard and forwards API, sign-in, photos and video to
#    the backend on 127.0.0.1:3000.
echo "🌐 Configuring NGINX..."
cat << 'NGINX_CONF' | sudo tee /etc/nginx/sites-available/argus > /dev/null
server {
    listen 80;
    server_name _;
    server_tokens off;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name _;
    server_tokens off;

    ssl_certificate     /etc/ssl/argus/cert.pem;
    ssl_certificate_key /etc/ssl/argus/key.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    root /var/www/argus/dist;
    index index.html;

    # Settings shared by every location forwarded to the backend. The backend
    # sends its own security headers on these responses.
    # X-Real-IP is overwritten with the real client address, so the backend's
    # rate limits apply per client (it only trusts this header from loopback).
    proxy_ssl_verify off;   # backend uses a self-signed certificate on loopback
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;

    location /auth/   { proxy_pass https://127.0.0.1:3000; }
    location /api/    { proxy_pass https://127.0.0.1:3000; }
    location /models/ { proxy_pass https://127.0.0.1:3000; }
    location /public/ { proxy_pass https://127.0.0.1:3000; }
    location = /stream-video { proxy_pass https://127.0.0.1:3000; }
    location = /view-stream  { proxy_pass https://127.0.0.1:3000; }

    # Case-profile photos: /dataset (list) and /dataset/... (photos, upload).
    location /dataset {
        client_max_body_size 11m;   # backend allows 10 MB photos
        proxy_pass https://127.0.0.1:3000;
    }

    # WebSockets: live video signalling. Long timeout so idle streams stay open.
    location ~ ^/ws-(stream|view)$ {
        proxy_pass https://127.0.0.1:3000;
        proxy_http_version 1.1;
        # Setting any header here drops the server-level ones, so repeat them.
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "Upgrade";
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }

    # The dashboard (static React build).
    location / {
        try_files $uri $uri/ /index.html;

        add_header Strict-Transport-Security "max-age=15552000; includeSubDomains" always;
        add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' wss://$host; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" always;
        add_header X-Frame-Options "DENY" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Referrer-Policy "no-referrer" always;
        add_header Cross-Origin-Opener-Policy "same-origin" always;
        add_header Permissions-Policy "camera=(self), microphone=(), geolocation=()" always;
    }
}
NGINX_CONF

sudo mkdir -p /var/www/argus/dist
sudo ln -sf /etc/nginx/sites-available/argus /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl restart nginx

cat << EOF

✅ Server setup complete. Next:

1. Add to $APP_DIR/backend/.env (see backend/.env.example; it already holds
   ARGUS_REDIS_URL, which this script set up) at least the lines below. Don't use the "dev" sign-in provider: the deploy runs in
   production mode, where the backend refuses it.
     SESSION_SECRET=<random, 32+ characters>
     ARGUS_PUBLIC_URL=https://<this server's address>
     ARGUS_STREAM_URL=https://<this server's address>
     ARGUS_BIND_HOST=127.0.0.1
     ARGUS_AUTH_PROVIDERS=google        (or entra, with its variables)
   and protect it:  chmod 600 $APP_DIR/backend/.env
2. Create $APP_DIR/backend/config/roles.json (see config/roles.example.json).
3. In the EC2 security group, allow only ports 22, 80 and 443.
4. From your machine, in the repository root:  bash scripts/deploy.sh
EOF
