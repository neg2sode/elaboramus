#!/bin/sh
# Make the certificate that lets tools/serve.py answer over https as well
# (Safari hands over the Pencil's in-between samples only there). Run once:
#
#     sh tools/cert.sh
#
# ca.crt goes on the iPad, which has to trust it. The key that signed it is
# never kept, so nobody, this computer included, can make another certificate
# the iPad would accept. The server's own is good only for this computer's names.
set -eu
umask 077
out="$(cd "$(dirname "$0")/.." && pwd)/private/https"
if [ -e "$out" ]; then echo "$out is already there; delete it first to start over (the iPad then needs the new ca.crt)." >&2; exit 1; fi
name="$(scutil --get LocalHostName).local"
ip="$(ipconfig getifaddr en0 || true)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 820 -keyout "$tmp/ca.key" -out "$tmp/ca.crt" \
  -config /dev/stdin <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = Elaboramus local test
[ext]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
EOF
openssl req -new -newkey rsa:2048 -sha256 -nodes -subj "/CN=$name" -keyout "$tmp/server.key" -out "$tmp/server.csr"
cat > "$tmp/ext" <<EOF
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:$name, DNS:localhost, IP:127.0.0.1${ip:+, IP:$ip}
EOF
openssl x509 -req -sha256 -days 820 -in "$tmp/server.csr" -CA "$tmp/ca.crt" -CAkey "$tmp/ca.key" \
  -set_serial "0x$(openssl rand -hex 8)" -extfile "$tmp/ext" -out "$tmp/server.crt"
mkdir -p "$out"
mv "$tmp/ca.crt" "$tmp/server.crt" "$tmp/server.key" "$out/"
echo "Made $out/ca.crt for the iPad. The address will be https://$name:8443"
