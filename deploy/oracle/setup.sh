#!/usr/bin/env bash
# Bootstrap the portfolio site on a fresh Oracle Cloud Always Free Ubuntu VM.
#
# Run as root (or with sudo). Idempotent: re-running it pulls the latest code,
# refreshes dependencies and restarts the services.
#
# Prerequisite: all eight repositories must be PUBLIC on GitHub before
# this script runs (it clones them without authentication).
set -euo pipefail

if [ "$(id -u)" != 0 ]; then
  echo "ERROR: run as root (sudo $0)" >&2
  exit 1
fi

GH_USER="mu8th"
BASE="/opt/portfolio"
REPOS=(portfolio-website api-contract-tester performance-profiler vulnerability-scanner code-rag faultline worldline scanline)

echo "==> Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates gnupg python3 >/dev/null

echo "==> Installing uv (Python package manager)"
if ! command -v uv >/dev/null 2>&1; then
  curl -LsSf https://astral.sh/uv/install.sh | sh
fi
UV="$(command -v uv || echo /root/.local/bin/uv)"

echo "==> Installing Caddy (reverse proxy + TLS)"
if ! command -v caddy >/dev/null 2>&1; then
  if apt-get install -y -qq caddy >/dev/null 2>&1; then
    echo "    installed from Ubuntu repositories"
  else
    # Fallback: official static binary (any release, any arch)
    ARCH="$(dpkg --print-architecture)"
    curl -fsSL "https://caddyserver.com/api/download?os=linux&arch=${ARCH}" -o /usr/local/bin/caddy
    chmod 0755 /usr/local/bin/caddy
    install -m 0755 -d /etc/caddy
    cat > /etc/systemd/system/caddy.service <<'CADDYUNIT'
[Unit]
Description=Caddy Web Server
After=network.target network-online.target
Wants=network-online.target

[Service]
User=root
ExecStart=/usr/local/bin/caddy run --environ --config /etc/caddy/Caddyfile
Restart=on-failure
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
CADDYUNIT
    echo "    installed official binary (apt package unavailable)"
  fi
fi

echo "==> Ensuring swap (small free-tier VMs need headroom)"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "==> Ensuring local firewall allows web traffic"
# Some Oracle Ubuntu images ship a default-deny INPUT chain that only opens
# port 22. Add ACCEPT rules for 80/443 if missing, and persist them so a
# reboot (e.g. unattended security updates) does not break the site.
if command -v iptables >/dev/null 2>&1; then
  iptables -C INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport 80 -j ACCEPT
  iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport 443 -j ACCEPT
  if ! dpkg -s iptables-persistent >/dev/null 2>&1; then
    apt-get install -y -qq iptables-persistent >/dev/null 2>&1 || true
  fi
  printf 'n\n' | netfilter-persistent save >/dev/null 2>&1 || true
fi

echo "==> Fetching repositories (must be public)"
mkdir -p "$BASE"
# A deploy happens completely or not at all. The site is served straight from
# these checkouts, so moving one of them forward while another cannot be
# fetched would leave new pages talking to an old backend. So: first make sure
# every repository can be reached, then fetch them all, and only then move any
# working tree. A failure before that last step leaves the running site as it was.
for r in "${REPOS[@]}"; do
  git ls-remote --exit-code --heads "https://github.com/${GH_USER}/${r}.git" main >/dev/null 2>&1 \
    || { echo "ERROR: cannot reach ${GH_USER}/${r} (branch main). Is the repository public?" >&2
         echo "       Nothing was changed; the site is still running its previous version." >&2
         exit 1; }
done
for r in "${REPOS[@]}"; do
  d="$BASE/$r"
  if [ -d "$d/.git" ]; then
    git -C "$d" fetch --quiet origin main \
      || { echo "ERROR: could not fetch ${GH_USER}/${r}. Nothing was changed." >&2; exit 1; }
  else
    echo "    $r: cloning"
    # A new checkout is not served or imported until the restart further down.
    git clone --quiet "https://github.com/${GH_USER}/${r}.git" "$d" \
      || { echo "ERROR: could not clone ${GH_USER}/${r}. Nothing else was changed." >&2; exit 1; }
  fi
done
for r in "${REPOS[@]}"; do
  d="$BASE/$r"
  # Hard reset, not pull --ff-only: a deploy target must mirror the remote
  # exactly, including after force-pushes and history rewrites.
  git -C "$d" reset --hard --quiet origin/main
  echo "    $r: at $(git -C "$d" rev-parse --short HEAD)"
done

echo "==> Creating virtual environments and installing dependencies"
"$UV" venv --allow-existing "$BASE/venvs/portfolio" >/dev/null
"$UV" pip install --quiet --python "$BASE/venvs/portfolio/bin/python" \
  -r "$BASE/portfolio-website/requirements.txt"
mkdir -p "$BASE/cache/matplotlib"
MPLCONFIGDIR="$BASE/cache/matplotlib" PYTHONPATH="$BASE/portfolio-website" \
  PORTFOLIO_SERVER_DIR="$BASE" "$BASE/venvs/portfolio/bin/python" \
  -c "import fastapi, uvicorn, yaml, httpx, ezdxf, matplotlib, backend.main"
"$UV" venv --allow-existing "$BASE/venvs/coderag" >/dev/null
"$UV" pip install --quiet --python "$BASE/venvs/coderag/bin/python" \
  fastapi "uvicorn[standard]" numpy
"$BASE/venvs/coderag/bin/python" -c "import fastapi, uvicorn, numpy"

echo "==> Writing systemd units"
cat > /etc/systemd/system/portfolio.service <<'UNIT'
[Unit]
Description=Portfolio website backend (FastAPI)
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/opt/portfolio/portfolio-website
Environment=PORTFOLIO_SERVER_DIR=/opt/portfolio
Environment=MPLCONFIGDIR=/opt/portfolio/cache/matplotlib
ExecStart=/opt/portfolio/venvs/portfolio/bin/python -m uvicorn backend.main:app --host 127.0.0.1 --port 8085
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/coderag.service <<'UNIT'
[Unit]
Description=Code-RAG demo server (simulation mode, no models)
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=/opt/portfolio/code-rag
Environment=RAG_SIMULATE=1
Environment=RAG_ROOT=/opt/portfolio/code-rag
Environment=RAG_SKIP_TESTS=1
ExecStart=/opt/portfolio/venvs/coderag/bin/python -m uvicorn coderag.main:app --host 127.0.0.1 --port 8090
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

echo "==> Writing Caddyfile (muath.online -> backend on 127.0.0.1:8085, automatic HTTPS)"
cat > /etc/caddy/Caddyfile <<'CADDY'
muath.online, www.muath.online {
	encode zstd gzip
	header {
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
		X-Frame-Options DENY
	}
	@versioned path /assets/* /styles.css /script.js
	header @versioned Cache-Control "public, max-age=86400"
	reverse_proxy 127.0.0.1:8085
}
CADDY

echo "==> Starting services"
systemctl daemon-reload
systemctl enable caddy portfolio coderag
systemctl restart portfolio coderag
# apt's postinst may have already started caddy with the distro default config;
# restart so our Caddyfile is guaranteed to be loaded.
systemctl restart caddy

sleep 3
echo ""
echo "==> Service status"
for s in caddy portfolio coderag; do
  printf "    %-10s %s\n" "$s:" "$(systemctl is-active "$s")"
done

echo ""
echo "==> Waiting for the portfolio backend (uvicorn needs a few seconds to boot)"
ok=0
for _ in $(seq 1 15); do
  if curl -fsS --max-time 10 http://127.0.0.1:8085/api/health >/dev/null 2>&1; then ok=1; break; fi
  sleep 2
done
if [ "$ok" = 1 ]; then
  curl -fsS --max-time 10 http://127.0.0.1:8085/api/health && echo ""
else
  echo "ERROR: /api/health failed, check 'journalctl -u portfolio'" >&2
  exit 1
fi

echo "==> Smoke test through Caddy HTTPS"
curl -fsS --retry 5 --retry-delay 2 --max-time 15 \
  --resolve muath.online:443:127.0.0.1 https://muath.online/api/health >/dev/null

echo "==> Smoke test all three CNC demo APIs"
curl -fsS --max-time 30 -H 'Content-Type: application/json' \
  -d '{"code":"G21 G90\nG0 X10 Y10\nG1 X20 Y20 F600"}' \
  http://127.0.0.1:8085/api/cnc/visualize >/dev/null
curl -fsS --max-time 30 -H 'Content-Type: application/json' \
  -d '{"sample":"mounting-plate"}' http://127.0.0.1:8085/api/cnc/convert >/dev/null
curl -fsS --max-time 30 -H 'Content-Type: application/json' \
  -d '{"sample":"scattered","algorithm":"all"}' \
  http://127.0.0.1:8085/api/cnc/optimize >/dev/null

echo "==> Smoke test the contract, scanner and profiler demos"
curl -fsS --max-time 30 http://127.0.0.1:8085/api/contract >/dev/null
curl -fsS --max-time 30 http://127.0.0.1:8085/api/scan | grep -q '"recall"'
curl -fsS --max-time 60 http://127.0.0.1:8085/api/profile | grep -q '"hot_path"'

echo "==> Smoke test WorldLine (scenarios, and a few seeds of the Raft cluster)"
curl -fsS --max-time 60 http://127.0.0.1:8085/api/worldline/scenarios | grep -q '"raft-vote-without-log-check"'
curl -fsS --max-time 60 -H 'Content-Type: application/json' \
  -d '{"scenario":"raft","seed_start":0,"count":3,"stop_after":null}' \
  http://127.0.0.1:8085/api/worldline/explore | grep -q '"fingerprint"'

echo "==> Smoke test ScanLine (the gallery, and the hero's program compiled)"
curl -fsS --max-time 60 http://127.0.0.1:8085/api/scanline/gallery | grep -q '"blackhole"'
curl -fsS --max-time 60 http://127.0.0.1:8085/api/scanline/built/blackhole | grep -q '"ok": *true'

echo ""
echo "============================================================"
echo " Done. Open the site at:  https://muath.online/"
echo " Logs:  journalctl -u portfolio -f   |   journalctl -u coderag -f"
echo " Update later: re-run this script (it is idempotent)."
echo "============================================================"
