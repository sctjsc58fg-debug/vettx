#!/bin/sh
# One-shot mTLS bootstrap for the signer <-> api/worker channel.
#
# Generates (idempotently) a private CA, a signer server certificate (SAN:
# DNS:signer, DNS:localhost, IP:127.0.0.1, IP:::1) and a client certificate.
# Server and client material go into TWO SEPARATE volumes so the signer never
# sees the client private key and api/worker never see the server private key.
# Existing complete material is left untouched unless
# SIGNER_TLS_FORCE_REGENERATE=true (rotation regenerates CA + both certs).
set -eu

SERVER_DIR="${SIGNER_TLS_DIR_SERVER:-/tls/server}"
CLIENT_DIR="${SIGNER_TLS_DIR_CLIENT:-/tls/client}"
DAYS="${SIGNER_TLS_DAYS:-825}"
CLIENT_DAYS="${SIGNER_TLS_CLIENT_DAYS:-365}"
CA_CN="${SIGNER_TLS_CA_CN:-p2p-marketplace-signer-ca}"
FORCE="${SIGNER_TLS_FORCE_REGENERATE:-false}"
OWNER_UID="${SIGNER_TLS_OWNER_UID:-1001}"
OWNER_GID="${SIGNER_TLS_OWNER_GID:-1001}"

mkdir -p "$SERVER_DIR" "$CLIENT_DIR"

if [ "$FORCE" != "true" ] \
  && [ -s "$SERVER_DIR/ca.crt" ] && [ -s "$SERVER_DIR/server.crt" ] && [ -s "$SERVER_DIR/server.key" ] \
  && [ -s "$CLIENT_DIR/ca.crt" ] && [ -s "$CLIENT_DIR/client.crt" ] && [ -s "$CLIENT_DIR/client.key" ]; then
  echo "signer-cert-init: existing mTLS material found; leaving untouched (set SIGNER_TLS_FORCE_REGENERATE=true to rotate)"
  exit 0
fi

umask 077
WORK="$(mktemp -d /tmp/signer-cert-init.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT

# --- Private CA ---
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$WORK/ca.key" 2>/dev/null
openssl req -x509 -new -nodes -key "$WORK/ca.key" -sha256 -days "$DAYS" -subj "/CN=$CA_CN" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -out "$WORK/ca.crt"

gen_leaf() {
  # $1 = basename ($1.key/.csr/.crt), $2 = CN, $3 = extfile
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$WORK/$1.key" 2>/dev/null
  openssl req -new -key "$WORK/$1.key" -subj "/CN=$2" -out "$WORK/$1.csr"
  openssl x509 -req -in "$WORK/$1.csr" -CA "$WORK/ca.crt" -CAkey "$WORK/ca.key" -CAcreateserial \
    -out "$WORK/$1.crt" -days "$CLIENT_DAYS" -sha256 -extfile "$3" 2>/dev/null
}

cat > "$WORK/server.ext" <<'EOF'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:signer,DNS:localhost,IP:127.0.0.1,IP:::1
EOF
gen_leaf server signer "$WORK/server.ext"

cat > "$WORK/client.ext" <<'EOF'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=clientAuth
EOF
gen_leaf client signer-api-worker "$WORK/client.ext"

# Install into the two volumes.
cp "$WORK/ca.crt" "$SERVER_DIR/ca.crt"
cp "$WORK/server.crt" "$SERVER_DIR/server.crt"
cp "$WORK/server.key" "$SERVER_DIR/server.key"
cp "$WORK/ca.crt" "$CLIENT_DIR/ca.crt"
cp "$WORK/client.crt" "$CLIENT_DIR/client.crt"
cp "$WORK/client.key" "$CLIENT_DIR/client.key"

chmod 755 "$SERVER_DIR" "$CLIENT_DIR"
chmod 644 "$SERVER_DIR/ca.crt" "$SERVER_DIR/server.crt" "$CLIENT_DIR/ca.crt" "$CLIENT_DIR/client.crt"
chmod 600 "$SERVER_DIR/server.key" "$CLIENT_DIR/client.key"

# Service containers run as the non-root marketplace user (uid 1001). The
# cert-init container runs as root only for this one-shot bootstrap.
if [ "$(id -u)" = "0" ]; then
  chown -R "$OWNER_UID:$OWNER_GID" "$SERVER_DIR" "$CLIENT_DIR"
fi

echo "signer-cert-init: generated CA + server cert ($SERVER_DIR) and client cert ($CLIENT_DIR)"
