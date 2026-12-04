#!/usr/bin/env bash
# Makes the TEST certificates and keys in this folder. They come from a throwaway test root made
# here, have nothing to do with the real Visilant root, and must never be installed on a gateway.
# The test root's own key is deleted at the end: nothing can sign with it afterwards.
#
# Needs OpenSSL 3 (LibreSSL, macOS's default openssl, makes different keys):
#   OPENSSL=$(brew --prefix openssl@3)/bin/openssl ./make-fixtures.sh
#
# The .p12 files the tests use are built inside the tests from these PEM files; none is kept here.
set -euo pipefail
OPENSSL="${OPENSSL:-openssl}"
"$OPENSSL" version | grep -q '^OpenSSL 3' || { echo "Use OpenSSL 3 (set OPENSSL=...)." >&2; exit 1; }
OUT="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
DATES=(-not_before 20200101000000Z -not_after 99991231235959Z)
GOOD="subjectAltName=DNS:gateway.visilant
extendedKeyUsage=serverAuth
keyUsage=critical,digitalSignature
basicConstraints=CA:FALSE"

root() { # name, subject
    "$OPENSSL" req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
        -keyout "$WORK/$1.key" -out "$OUT/$1.pem" -subj "$2" "${DATES[@]}" \
        -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
}
p256() { # key file
    "$OPENSSL" genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 -out "$1"
}
# name, key file, signing root, serial, extensions, [dates...]
leaf() {
    local name=$1 key=$2 ca=$3 serial=$4 ext=$5
    shift 5
    local dates=("${DATES[@]}")
    if [ $# -gt 0 ]; then dates=("$@"); fi
    "$OPENSSL" req -new -key "$key" -out "$WORK/$name.csr" -subj "/O=Visilant Test/CN=gateway.visilant"
    "$OPENSSL" x509 -req -in "$WORK/$name.csr" -CA "$OUT/$ca.pem" -CAkey "$WORK/$ca.key" \
        -set_serial "$serial" "${dates[@]}" -extfile <(printf '%s' "$ext") -out "$OUT/$name.pem"
}

root test-root "/O=Visilant Test/CN=Test Root"
root other-root "/O=Someone Else/CN=Other Root"

# Good gateway certificates: gateway (the one tests/https.test.ts serves) and a second one, for
# replacing it. other.key belongs to neither.
p256 "$OUT/gateway.key"
leaf gateway "$OUT/gateway.key" test-root 0x0a1b2c "$GOOD"
p256 "$OUT/gateway-2.key"
leaf gateway-2 "$OUT/gateway-2.key" test-root 0x0a1b2d "$GOOD"
p256 "$OUT/other.key"

# One certificate per refusal. Each has its own key next to it.
bad() { # name, serial, signing root, extensions, [dates...]
    local name=$1 serial=$2 ca=$3 ext=$4
    shift 4
    p256 "$OUT/$name.key"
    leaf "$name" "$OUT/$name.key" "$ca" "$serial" "$ext" "$@"
}
bad wrong-root 0x0b0001 other-root "$GOOD"
bad wrong-name 0x0b0002 test-root "subjectAltName=DNS:printer.visilant
extendedKeyUsage=serverAuth
basicConstraints=CA:FALSE"
bad extra-ip 0x0b0003 test-root "subjectAltName=DNS:gateway.visilant,IP:192.168.1.20
extendedKeyUsage=serverAuth
basicConstraints=CA:FALSE"
bad ca-true 0x0b0004 test-root "subjectAltName=DNS:gateway.visilant
extendedKeyUsage=serverAuth
basicConstraints=CA:TRUE"
bad no-server-auth 0x0b0005 test-root "subjectAltName=DNS:gateway.visilant
extendedKeyUsage=clientAuth
basicConstraints=CA:FALSE"
bad no-digital-signature 0x0b0006 test-root "subjectAltName=DNS:gateway.visilant
extendedKeyUsage=serverAuth
keyUsage=critical,keyEncipherment
basicConstraints=CA:FALSE"
bad not-yet-valid 0x0b0007 test-root "$GOOD" -not_before 20990101000000Z -not_after 99991231235959Z

# An RSA key, refused: gateways use P-256 only.
"$OPENSSL" genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$OUT/rsa.key"
leaf rsa "$OUT/rsa.key" test-root 0x0b0008 "$GOOD"

# A P-256 key with explicit curve parameters instead of the named-curve OID, as LibreSSL makes
# them. Android refuses such a certificate.
p256 "$WORK/named.key"
"$OPENSSL" pkey -in "$WORK/named.key" -out "$WORK/explicit-ec.key"
"$OPENSSL" ec -in "$WORK/named.key" -param_enc explicit -out "$WORK/explicit-ec-sec1.key" 2>/dev/null
"$OPENSSL" pkcs8 -topk8 -nocrypt -in "$WORK/explicit-ec-sec1.key" -out "$OUT/explicit-ec.key"
leaf explicit-ec "$OUT/explicit-ec.key" test-root 0x0b0009 "$GOOD"

echo "Test certificates written to $OUT"
