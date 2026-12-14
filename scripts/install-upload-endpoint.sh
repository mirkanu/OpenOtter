#!/usr/bin/env bash
# install-upload-endpoint — puts the upload endpoint in place on the
# production host.
#
# The endpoint is the door Voice Recorder Pro pushes a recording through.
# It needs four things on the host, and this script does all four:
#
#   1. The nginx vhost, from deploy/nginx/upload.gsdlabs.dev.conf.
#   2. Two inbound ports (80 for the ACME challenge and the plain-HTTP
#      fallback, 443 for the endpoint). Everything else stays closed.
#   3. A certificate for the hostname, from Let's Encrypt's webroot method
#      — no other port has to be open for it.
#   4. A renewal hook, so the certificate is reloaded when it is renewed.
#
# It is idempotent: running it twice leaves the host in the same state.
#
# The DNS record is not made here. The hostname has to point at this host
# before the certificate can be issued, and the record is DNS-only — a
# proxied record would cap the request at 100 MB.
#
# Usage: scripts/install-upload-endpoint.sh
#   ACME_EMAIL   the address Let's Encrypt sends expiry notices to. When it
#                is not set, the certificate is registered without one.
set -uo pipefail

HOSTNAME_SITE="upload.gsdlabs.dev"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VHOST_SOURCE="$REPO_DIR/deploy/nginx/upload.gsdlabs.dev.conf"
VHOST_TARGET="/etc/nginx/sites-available/$HOSTNAME_SITE"
CERT_DIR="/etc/letsencrypt/live/$HOSTNAME_SITE"
WEBROOT="/var/www/html"

failures=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; failures=$((failures + 1)); }

as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  else
    sudo -n "$@"
  fi
}

echo "install-upload-endpoint: $HOSTNAME_SITE"

if [ ! -f "$VHOST_SOURCE" ]; then
  fail "the nginx vhost is in the repository ($VHOST_SOURCE)"
  exit 1
fi
pass "the nginx vhost is in the repository"

# --- 1. The vhost ---
# The vhost names the host's own addresses rather than the wildcard:
# Tailscale already holds the tailscale address on port 443, and a wildcard
# bind would fail with "address already in use". The two placeholders are
# filled in with the addresses the host answers on.
PUBLIC_IPV4="$(curl -4 -fsS -m 15 ifconfig.me 2>/dev/null || true)"
if [ -z "$PUBLIC_IPV4" ]; then
  PUBLIC_IPV4="$(ip -4 addr show scope global | awk '/inet /{split($2,a,"/"); print a[1]; exit}')"
fi
PUBLIC_IPV6="$(curl -6 -fsS -m 15 ifconfig.me 2>/dev/null || true)"
if [ -z "$PUBLIC_IPV6" ]; then
  PUBLIC_IPV6="$(ip -6 addr show scope global | awk '/inet6 /{split($2,a,"/"); print a[1]; exit}')"
fi

if [ -z "$PUBLIC_IPV4" ]; then
  fail "the host's public IPv4 address could not be found"
  exit 1
fi
pass "the host answers on $PUBLIC_IPV4${PUBLIC_IPV6:+ and $PUBLIC_IPV6}"

as_root mkdir -p "$(dirname "$VHOST_TARGET")"
sed -e "s/__PUBLIC_IPV4__/$PUBLIC_IPV4/g" \
    -e "s/__PUBLIC_IPV6__/${PUBLIC_IPV6:-::1}/g" \
    "$VHOST_SOURCE" | as_root tee "$VHOST_TARGET" >/dev/null
as_root ln -sfn "$VHOST_TARGET" "/etc/nginx/sites-enabled/$HOSTNAME_SITE"
pass "the vhost is installed"

as_root mkdir -p "$WEBROOT/.well-known/acme-challenge"

# --- 2. The ports ---
for port in 80 443; do
  if as_root ufw status | grep -q "^$port/tcp"; then
    pass "port $port is already open"
  else
    as_root ufw allow "$port/tcp" comment "the upload endpoint ($HOSTNAME_SITE)"
    if as_root ufw status | grep -q "^$port/tcp"; then
      pass "port $port is open"
    else
      fail "port $port is open"
    fi
  fi
done

# --- 3. The certificate ---
if [ -f "$CERT_DIR/fullchain.pem" ]; then
  pass "the certificate is already in place"
else
  as_root ufw reload >/dev/null 2>&1 || true
  if [ -n "${ACME_EMAIL:-}" ]; then
    as_root certbot certonly --webroot -w "$WEBROOT" \
      -d "$HOSTNAME_SITE" --non-interactive --agree-tos \
      --email "$ACME_EMAIL" \
      || fail "the certificate was issued"
  else
    as_root certbot certonly --webroot -w "$WEBROOT" \
      -d "$HOSTNAME_SITE" --non-interactive --agree-tos \
      --register-unsafely-without-email \
      || fail "the certificate was issued"
  fi
  [ -f "$CERT_DIR/fullchain.pem" ] && pass "the certificate is in place"
fi

# --- 4. The renewal hook ---
HOOK="/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh"
as_root mkdir -p "$(dirname "$HOOK")"
as_root tee "$HOOK" >/dev/null <<'HOOK'
#!/usr/bin/env bash
# Reload nginx after the certificate is renewed. The certificate is renewed
# automatically by certbot.timer; without this the new one is not served
# until nginx is restarted by hand.
systemctl reload nginx
HOOK
as_root chmod 755 "$HOOK"
pass "the renewal hook is installed"

# --- 5. nginx ---
if as_root nginx -t >/dev/null 2>&1; then
  pass "the configuration is valid"
  as_root systemctl reload nginx
  sleep 1
  pass "nginx was reloaded"
else
  fail "the configuration is valid"
  as_root nginx -t
  exit 1
fi

# --- 6. The endpoint answers ---
# A reload that cannot bind a port leaves nginx running the old
# configuration and says so in its error log. The endpoint is checked
# rather than assumed.
if curl -fsS -m 15 --resolve "$HOSTNAME_SITE:443:$PUBLIC_IPV4" \
   "https://$HOSTNAME_SITE/healthz" >/dev/null 2>&1; then
  pass "the endpoint answers over TLS"
else
  fail "the endpoint answers over TLS"
  as_root tail -5 /var/log/nginx/error.log 2>/dev/null
fi

echo ""
if [ "$failures" -eq 0 ]; then
  echo "install-upload-endpoint: the endpoint is in place"
  exit 0
fi
echo "install-upload-endpoint: $failures step(s) failed"
exit 1
