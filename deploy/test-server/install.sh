#!/usr/bin/env bash
# FUO private test server: one command sets up the API, the staff console and HTTPS on an Ubuntu
# server (22.04 or 24.04). Read README.md in this folder first.
#
#   sudo bash deploy/test-server/install.sh            install, and again after every git pull
#   sudo bash deploy/test-server/install.sh --ai-key   add or change the Claude key (other languages)
#   sudo bash deploy/test-server/install.sh --google-maps   use Google for road directions (Enter: free service)
#   sudo bash deploy/test-server/install.sh --check    run the trip and directions checks again
#   sudo bash deploy/test-server/install.sh --reset    delete all test data and settings
#
# Safe to run again: it keeps the settings and data from the first run.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$HERE/.env"
PROJECT=fuo-test
SELF="sudo bash $HERE/install.sh"

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31mx %s\033[0m\n' "$*" >&2; exit 1; }
dc()   { docker compose --project-directory "$HERE" -f "$HERE/docker-compose.yml" "$@"; }
rand_hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }
rand_b64() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }
env_get()  { [ -f "$ENV_FILE" ] || return 0; sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }
env_set()  {   # replace or add KEY=VALUE in .env; the file stays private (600)
  local tmp; tmp="$(mktemp "$HERE/.env.XXXXXX")"
  grep -v "^$1=" "$ENV_FILE" > "$tmp" || true
  printf '%s=%s\n' "$1" "$2" >> "$tmp"
  chmod 600 "$tmp"; mv "$tmp" "$ENV_FILE"
}
valid_key() { [[ "$1" =~ ^sk-ant-[A-Za-z0-9_-]{20,}$ ]]; }
valid_gkey() { [[ "$1" =~ ^AIza[0-9A-Za-z_-]{30,}$ ]]; }

public_ip() {
  local ip url
  for url in https://checkip.amazonaws.com https://api.ipify.org; do
    ip="$(curl -fsS --max-time 6 "$url" 2>/dev/null | tr -d '[:space:]')" || continue
    if [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then echo "$ip"; return 0; fi
  done
  return 0
}

need_tools() {
  if ! command -v curl >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl >/dev/null || true
  fi
  if docker compose version >/dev/null 2>&1; then return 0; fi
  bold "Installing Docker (first time only)..."
  if command -v apt-get >/dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update -qq || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io docker-compose-v2 >/dev/null || true
    systemctl enable --now docker >/dev/null 2>&1 || true
  fi
  docker compose version >/dev/null 2>&1 \
    || die "Docker could not be installed by this script. Install Docker Engine with the Compose plugin (docs.docker.com/engine/install/ubuntu), then run this script again."
}

first_run() {
  if docker volume inspect "${PROJECT}_pgdata" >/dev/null 2>&1; then
    die "The settings file is missing but test data from an earlier install exists. Put $ENV_FILE back, or start again with:  $SELF --reset"
  fi
  bold "First install: two questions."
  local ip fallback domain key
  ip="$(public_ip)"
  fallback=""; [ -n "$ip" ] && fallback="${ip//./-}.sslip.io"
  domain="${FUO_DOMAIN:-}"
  if [ -z "$domain" ]; then
    echo "1) The web address for this server, for example test.myfuo.com."
    echo "   Its DNS 'A' record must point to this server${ip:+ ($ip)}."
    [ -n "$fallback" ] && echo "   No address yet? Press Enter to use $fallback (free, works straight away)."
    read -r -p "   Address: " domain || true
    domain="${domain:-$fallback}"
  fi
  domain="$(printf '%s' "$domain" | tr '[:upper:]' '[:lower:]' | sed -e 's#^https\?://##' -e 's#/.*$##' | tr -d '[:space:]')"
  [[ "$domain" == localhost || "$domain" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
    || die "That is not a web address: '$domain'. Run the script again."

  key="${ANTHROPIC_API_KEY:-}"
  if [ -z "$key" ]; then
    echo
    echo "2) Claude API key for other languages (speaking a destination, chat translation)."
    echo "   It starts with sk-ant- (platform.claude.com > API keys). Press Enter to skip:"
    echo "   FUO then works in English, and you can add the key later with:  $SELF --ai-key"
    read -r -s -p "   Key (hidden): " key || true; echo
  fi
  key="$(printf '%s' "$key" | tr -d '[:space:]')"
  if [ -n "$key" ] && ! valid_key "$key"; then
    warn "That does not look like a Claude API key (it starts with sk-ant-). Skipped: English only for now."
    key=""
  fi

  (
    umask 077
    cat > "$ENV_FILE" <<EOF
# FUO test server settings, written by install.sh on $(date -u +%F). Private: it holds keys and passwords.
# TEST MODE: sign-in codes show on screen, cards are test cards, ID checks are simulated. Not for real riders.
FUO_DOMAIN=$domain
CONSOLE_DOMAIN=$domain
NODE_ENV=development
PORT=8080
PUBLIC_URL=https://$domain
CORS_ORIGINS=https://$domain,https://myfuo.com,https://www.myfuo.com
# The API sits behind Caddy on Docker's private network.
TRUST_PROXY=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16

DB_PASSWORD=$(rand_hex 24)
JWT_SECRET=$(rand_hex 48)
OTP_PEPPER=$(rand_hex 24)
DATA_ENCRYPTION_KEY=$(rand_b64 32)
MOCK_WEBHOOK_SECRET=$(rand_hex 24)
SEED_STAFF_PASSWORD=Fuo-$(rand_hex 6)

# Test-mode services: no accounts needed; nothing is really sent or charged.
OTP_DEV_ECHO=true
SMS_PROVIDER=console
PAYMENT_PROVIDER=mock
PAYMENT_MODE=sandbox
KYC_PROVIDER=mock
STORAGE_PROVIDER=local
PUSH_PROVIDER=console
CALL_PROVIDER=console
WHATSAPP_PROVIDER=none
EMAIL_PROVIDER=outbox
FLIGHT_PROVIDER=mock
PAYOUT_PROVIDER=manual

# Road distances from the free public OSRM service. If it is slow or down, FUO estimates the distance itself.
# Google instead (paid, steadier):  install.sh --google-maps
ROUTING_PROVIDER=osrm
OSRM_URL=https://router.project-osrm.org

# Other languages (Claude). AI_PROVIDER=none means English only.
AI_PROVIDER=$([ -n "$key" ] && echo anthropic || echo none)
AI_MODEL=claude-opus-5-5
ANTHROPIC_API_KEY=$key
EOF
  )
  chmod 600 "$ENV_FILE"
}

write_console_settings() {
  mkdir -p "$HERE/console-settings"
  cat > "$HERE/console-settings/config.js" <<'EOF'
// Written by install.sh: the staff console talks to the FUO API on this same address.
window.FUO_API_URL = window.location.origin;
window.FUO_APP_LINKS = window.FUO_APP_LINKS || { apk: '', play: '', apple: '' };
EOF
  chmod 755 "$HERE/console-settings"; chmod 644 "$HERE/console-settings/config.js"
}

check_dns() {
  local domain="$1" ip="$2" resolved
  [ "$domain" = localhost ] && { warn "localhost: only this computer can open it. Phones need a real address."; return 0; }
  resolved="$(getent ahostsv4 "$domain" 2>/dev/null | awk 'NR==1 {print $1}')"
  if [ -z "$resolved" ]; then
    warn "$domain does not point anywhere yet. Add a DNS A record for it with the value ${ip:-the IP address of this server}. HTTPS starts working a few minutes after that."
  elif [ -n "$ip" ] && [ "$resolved" != "$ip" ]; then
    warn "$domain points to $resolved, but this server is $ip. HTTPS will not work until the DNS A record points here."
  fi
}

open_ports() {
  if command -v ufw >/dev/null 2>&1 && grep -q "Status: active" <<<"$(ufw status 2>/dev/null)"; then
    ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
    echo "Firewall (ufw): ports 80 and 443 are open."
  fi
}

start() {
  bold "Building and starting FUO (the first time takes a few minutes)..."
  if ! dc up -d --build --remove-orphans; then
    dc ps -a >&2 || true
    dc logs --tail 40 >&2 || true
    die "FUO did not start; the lines above say why. If they say port 80 or 443 is in use, another web server (nginx, apache) is running on this machine: stop it, or use a fresh server."
  fi
}

wait_api() {
  local cid status="starting"
  cid="$(dc ps -q api)"
  [ -n "$cid" ] || die "The API container is not running. See:  docker compose -f $HERE/docker-compose.yml logs api"
  for _ in $(seq 1 60); do
    status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo gone)"
    [ "$status" = healthy ] && return 0
    sleep 3
  done
  dc logs --tail 60 api >&2 || true
  die "The FUO API did not become ready (status: $status). The lines above say why."
}

check_https() {
  local domain="$1"
  [ "$domain" = localhost ] && return 1
  for _ in $(seq 1 24); do
    curl -fsS --max-time 8 "https://$domain/health" >/dev/null 2>&1 && return 0
    sleep 5
  done
  return 1
}

check_trip() {
  bold "Full trip check: a test rider and a test driver, from sign-up to payment..."
  dc exec -T api node apps/api/dist/tools/check-trip.js \
    || warn "The full trip check failed at the step shown above. Send that output to whoever looks after the server."
}

check_route() {
  bold "Checking road directions..."
  dc exec -T api node apps/api/dist/tools/check-route.js && return 0
  if [ "$(env_get ROUTING_PROVIDER)" = google ]; then
    warn "Google did not give directions (see above). Until it does, FUO estimates distances itself. Change the key, or go back to the free service, with:  $SELF --google-maps"
  else
    warn "The free directions service did not answer well (see above). When that happens FUO estimates distances itself. For steadier directions use Google:  $SELF --google-maps"
  fi
}

check_ai() {
  [ "$(env_get AI_PROVIDER)" = anthropic ] || return 0
  bold "Checking other languages with Claude..."
  dc exec -T api node apps/api/dist/tools/check-ai.js \
    || warn "The language check failed (see above). FUO understands English only until it passes. Change the key with:  $SELF --ai-key"
}

summary() {
  local domain ai roads
  domain="$(env_get FUO_DOMAIN)"
  if [ "$(env_get AI_PROVIDER)" = anthropic ]; then ai="on (Claude)"; else ai="off, English only (add a key:  $SELF --ai-key)"; fi
  if [ "$(env_get ROUTING_PROVIDER)" = google ]; then roads="Google (billed per request)"; else roads="free public service (for Google:  $SELF --google-maps)"; fi
  bold "FUO test server is running."
  cat <<EOF
  App server address (for the APK build):  https://$domain
  Staff console:                           https://$domain/console/
  Staff sign-in:                           admin@fuo.test   password: $(env_get SEED_STAFF_PASSWORD)
  Other languages:                         $ai
  Road directions:                         $roads

  TEST MODE: sign-in codes show on the phone screen, cards are test cards ("Add a test card"
  in Account), ID checks are simulated, push messages are off (keep the driver app open).

  Next: build the app with the address above (README.md, step 3), then follow LIVE_TEST.md.
EOF
}

set_ai_key() {
  [ -f "$ENV_FILE" ] || die "Install first:  $SELF"
  local key="${ANTHROPIC_API_KEY:-}"
  if [ -z "$key" ]; then
    read -r -s -p "Claude API key (starts with sk-ant-; hidden). Press Enter to turn other languages off: " key || true; echo
  fi
  key="$(printf '%s' "$key" | tr -d '[:space:]')"
  if [ -z "$key" ]; then
    env_set AI_PROVIDER none; env_set ANTHROPIC_API_KEY ""
    echo "Other languages are off: English only."
  else
    valid_key "$key" || die "That does not look like a Claude API key (it starts with sk-ant-). Nothing changed."
    env_set AI_PROVIDER anthropic; env_set ANTHROPIC_API_KEY "$key"
  fi
  dc up -d --no-deps --force-recreate api
  wait_api
  check_ai
  summary
}

set_google_key() {
  [ -f "$ENV_FILE" ] || die "Install first:  $SELF"
  local key="${GOOGLE_MAPS_API_KEY:-}"
  if [ -z "$key" ]; then
    echo "Google road directions: real roads and times with traffic, instead of the free public service."
    echo "Use a SERVER key from console.cloud.google.com with the Routes API turned on. Not the app's"
    echo "Maps SDK for Android key. Google bills every request: set a budget alert in Google Cloud."
    read -r -s -p "Google key (starts with AIza; hidden). Press Enter to use the free service: " key || true; echo
  fi
  key="$(printf '%s' "$key" | tr -d '[:space:]')"
  if [ -z "$key" ]; then
    env_set ROUTING_PROVIDER osrm; env_set GOOGLE_MAPS_API_KEY ""
    echo "Road directions: the free public service."
  else
    valid_gkey "$key" || die "That does not look like a Google API key (it starts with AIza). Nothing changed."
    wait_api
    bold "Trying the key with Google before saving it..."
    printf '%s' "$key" | dc exec -T api node apps/api/dist/tools/check-route.js --google-key-on-stdin \
      || die "Google did not give directions with that key (the reason is above), so nothing changed. Check that the Routes API is turned on in the key's Google Cloud project, that billing is on, and that the key is not limited to Android apps or to other server addresses."
    env_set ROUTING_PROVIDER google; env_set GOOGLE_MAPS_API_KEY "$key"
  fi
  dc up -d --no-deps --force-recreate api
  wait_api
  check_route
  summary
}

reset_all() {
  echo "This deletes ALL test data on this server (accounts, trips, uploads) and the settings file."
  local answer=""
  read -r -p "Type reset to continue: " answer || true
  [ "$answer" = reset ] || die "Nothing was deleted."
  if [ -f "$ENV_FILE" ]; then dc down -v --remove-orphans || true; else docker compose -p "$PROJECT" down -v --remove-orphans || true; fi
  rm -f "$ENV_FILE" "$HERE/console-settings/config.js"
  rmdir "$HERE/console-settings" 2>/dev/null || true
  echo "Deleted. Install again with:  $SELF"
}

MODE="${1:-}"
case "$MODE" in
  ""|--ai-key|--google-maps|--check|--reset) ;;
  -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
  *) die "Unknown option '$MODE'. Use --ai-key, --google-maps, --check, --reset, or nothing." ;;
esac
[ "$(id -u)" -eq 0 ] || die "Run it with sudo:  sudo bash $0 $MODE"

case "$MODE" in
  --reset) need_tools; reset_all; exit 0 ;;
  --ai-key) need_tools; set_ai_key; exit 0 ;;
  --google-maps) need_tools; set_google_key; exit 0 ;;
  --check) need_tools; [ -f "$ENV_FILE" ] || die "Install first:  $SELF"; wait_api; check_trip; check_route; exit 0 ;;
esac

need_tools
[ -f "$ENV_FILE" ] || first_run
write_console_settings
DOMAIN="$(env_get FUO_DOMAIN)"
check_dns "$DOMAIN" "$(public_ip)"
open_ports
start
wait_api
if check_https "$DOMAIN"; then
  echo "HTTPS works: https://$DOMAIN"
elif [ "$DOMAIN" != localhost ]; then
  warn "https://$DOMAIN does not answer yet. Check: (1) the DNS A record points to this server, (2) ports 80 and 443 are open in your cloud provider's firewall. Caddy's log:"
  dc logs --tail 15 caddy >&2 || true
fi
check_trip
check_route
check_ai
summary
