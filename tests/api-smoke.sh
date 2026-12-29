#!/usr/bin/env bash
set -euo pipefail

BASE_URL="${API_BASE_URL:-http://api:3000}"
passed=0

check() {
  local name="$1" method="$2" path="$3" expected="$4" body="${5:-}"
  local actual response_file
  response_file="$(mktemp)"
  if [[ -n "$body" ]]; then
    actual="$(curl --silent --show-error --output "$response_file" --write-out '%{http_code}' \
      --request "$method" --header 'content-type: application/json' --data "$body" "$BASE_URL$path")"
  else
    actual="$(curl --silent --show-error --output "$response_file" --write-out '%{http_code}' \
      --request "$method" "$BASE_URL$path")"
  fi
  if [[ "$actual" != "$expected" ]]; then
    printf 'FAIL %-38s expected=%s actual=%s body=' "$name" "$expected" "$actual"
    head -c 500 "$response_file"; printf '\n'
    rm -f "$response_file"
    return 1
  fi
  printf 'PASS %-38s HTTP %s\n' "$name" "$actual"
  rm -f "$response_file"
  passed=$((passed + 1))
}

check_body() {
  local name="$1" method="$2" path="$3" expected="$4" contains="$5" body="${6:-}"
  local actual response_file
  response_file="$(mktemp)"
  if [[ -n "$body" ]]; then
    actual="$(curl --silent --show-error --output "$response_file" --write-out '%{http_code}' \
      --request "$method" --header 'content-type: application/json' --data "$body" "$BASE_URL$path")"
  else
    actual="$(curl --silent --show-error --output "$response_file" --write-out '%{http_code}' \
      --request "$method" "$BASE_URL$path")"
  fi
  if [[ "$actual" != "$expected" ]] || ! grep -q "$contains" "$response_file"; then
    printf 'FAIL %-38s expected=%s actual=%s body=' "$name" "$expected" "$actual"
    head -c 500 "$response_file"; printf '\n'
    rm -f "$response_file"
    return 1
  fi
  printf 'PASS %-38s HTTP %s (body matched)\n' "$name" "$actual"
  rm -f "$response_file"
  passed=$((passed + 1))
}

check_body 'liveness responds' GET '/health' 200 '"status":"ok"'
check_body 'readiness checks dependencies' GET '/ready' 200 '"status":"ready"'
check_body 'public listings search' GET '/api/listings' 200 '"success":true'
check_body 'public categories endpoint' GET '/api/admin/categories' 200 '"success":true'
check_body 'unknown route uses API envelope' GET '/__smoke_missing_route__' 404 '"code":"NOT_FOUND"'
check_body 'protected profile rejects anonymous' GET '/api/auth/me' 401 '"code":"UNAUTHORIZED"'
check_body 'protected orders reject anonymous' GET '/api/orders' 401 '"code":"UNAUTHORIZED"'
check_body 'protected wallet rejects anonymous' GET '/api/escrow/wallet/withdrawals' 401 '"code":"UNAUTHORIZED"'
check_body 'bad auth payload rejected' POST '/api/auth/register' 400 '"code":"VALIDATION_ERROR"' '{}'
check_body 'webhook rejects missing signature' POST '/api/escrow/webhooks/smoke' 401 '"code":"UNAUTHORIZED"' '{}'

printf '\nAPI smoke checks passed: %d\n' "$passed"
