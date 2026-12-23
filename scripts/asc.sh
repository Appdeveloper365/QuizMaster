#!/usr/bin/env bash
# asc.sh — minimal App Store Connect API client (ES256 JWT via openssl).
#
# Usage:
#   ./asc.sh apps                              list apps
#   ./asc.sh create-app <bundleId> <name> <sku>
#   ./asc.sh profiles <bundleId>               list profiles for a bundle
#   ./asc.sh profile-content <profileId>       print a profile's .mobileprovision
#
# The .p8 key is read but never printed.
set -euo pipefail

KEY_ID="RD8VX4S2SM"
ISSUER="440742e0-1005-4c80-b0b0-abb3ed43ba04"
KEY_PATH="$HOME/.private_keys/AuthKey_${KEY_ID}.p8"
BASE="https://api.appstoreconnect.apple.com"

b64() { openssl base64 -A | tr -d '\n' | tr '+/' '-_' | tr -d '='; }

# openssl dgst emits a DER-encoded ECDSA signature; ES256 JWTs require the raw
# 64-byte r||s form instead. Parse the ASN.1 INTEGERs and re-pack them.
# (asn1parse needs a real file — it does not read the signature from stdin.)
der_to_p1363() {
  local der="$1"
  openssl asn1parse -inform DER -in "$der" 2>/dev/null \
    | awk -F: '/INTEGER/ { gsub(/ /, "", $NF); print $NF }' \
    | while read -r hex; do
        hex="${hex#00}" # strip the leading zero sign byte
        printf '%064s' "$hex" | tail -c 64
      done | xxd -r -p
}

make_jwt() {
  local header claims signature now der
  header=$(printf '{"alg":"ES256","kid":"%s","typ":"JWT"}' "$KEY_ID" | b64)
  now=$(date +%s)
  claims=$(printf '{"iss":"%s","exp":%d,"aud":"appstoreconnect-v1","iat":%d}' \
    "$ISSUER" "$(( now + 1200 ))" "$now" | b64)
  der=$(mktemp)
  printf '%s.%s' "$header" "$claims" | openssl dgst -sha256 -sign "$KEY_PATH" -binary -out "$der"
  signature=$(der_to_p1363 "$der" | b64)
  rm -f "$der"
  printf '%s.%s.%s' "$header" "$claims" "$signature"
}

api() { # api <method> <path> [json-body]
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -g -X "$method" "$BASE$path" -H "Authorization: Bearer $(make_jwt)")
  [ -n "$body" ] && args+=(-H 'Content-Type: application/json' -d "$body")
  curl "${args[@]}"
}

rows() { # rows <jq-filter> — tolerate empty/error responses
  jq -r "${1:-empty} // empty" 2>/dev/null
}

bundle_id_data_id() {
  local identifier="$1"
  api GET "/v1/bundleIds?filter%5Bidentifier%5D=$identifier" | rows '.data[0].id'
}

cmd="${1:-}"
shift || true
case "$cmd" in
  apps)
    api GET "/v1/apps?limit=200" | rows '.data[] | "\(.attributes.bundleId)\t\(.id)\t\(.attributes.name)"'
    ;;
  create-app)
    bundle="$1"; name="$2"; sku="$3"
    bid=$(bundle_id_data_id "$bundle")
    [ -n "$bid" ] || { echo "asc: bundleId $bundle is not registered in the portal" >&2; exit 1; }
    api POST /v1/apps "$(jq -nc --arg n "$name" --arg b "$bundle" --arg s "$sku" --arg id "$bid" \
      '{data:{type:"apps",attributes:{name:$n,bundleId:$b,sku:$s,primaryLocale:"en-US"},
        relationships:{bundleId:{data:{type:"bundleIds",id:$id}}}}}')" \
      | jq -r 'if .data then "created app \(.data.id) — \(.data.attributes.bundleId)" else . end'
    ;;
  profiles)
    bundle="$1"
    bid=$(bundle_id_data_id "$bundle")
    [ -n "$bid" ] || { echo "asc: bundleId $bundle is not registered in the portal" >&2; exit 1; }
    api GET "/v1/profiles?filter%5BbundleId%5D=$bid&limit=200" \
      | rows '.data[] | "\(.id)\t\(.attributes.name)\t\(.attributes.profileType)\t\(.attributes.profileState)"'
    ;;
  profile-content)
    # The .mobileprovision bytes are inline on the profile resource (base64 CMS),
    # not at a separate /content endpoint.
    api GET "/v1/profiles/$1" | jq -r '.data.attributes.profileContent' | openssl base64 -d -A
    ;;
  raw)
    api "$@"
    ;;
  *)
    echo "usage: asc.sh {apps|create-app|profiles|profile-content|raw} ..." >&2
    exit 1
    ;;
esac