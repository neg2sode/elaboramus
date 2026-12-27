#!/usr/bin/env python3
"""Serve the app for testing, to this computer and to others on the Wi-Fi:

    python3 tools/serve.py [port]        (8000 unless given)

With a certificate (tools/cert.sh makes it, once), also over https on port 8443:
use that one to test the Pencil. Over plain http Safari keeps the Pencil's
in-between samples to itself, and quick circles come out as polygons.

Unlike `python3 -m http.server`, browsers never keep old files. On another
device over http there is no service worker (it needs https), and Safari then mixed old
scripts with new ones, which broke drawing. Here nothing is stored, and on
other devices the scripts and styles also carry their time of change in their
address, so copies kept from before aren't used either.
"""
import re
import ssl
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HIDDEN = {'private', 'field-notes'}
CERT = ROOT / 'private' / 'https'
HTTPS_PORT = 8443


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def send_head(self):
        path = Path(self.translate_path(self.path)).resolve()
        parts = path.relative_to(ROOT).parts if path.is_relative_to(ROOT) else ('..',)
        # Compared as folders, not by name: to macOS, PRIVATE is private too.
        hidden = [ROOT / h for h in HIDDEN if (ROOT / h).exists()]
        if any(p.startswith('.') for p in parts) or any(
                d.exists() and d.samefile(h) for d in (path, *path.parents) for h in hidden):
            self.send_error(404)
            return None
        return super().send_head()

    def do_GET(self):
        host = self.headers.get('Host', '').rsplit(':', 1)[0]
        if self.path.split('?')[0] not in ('/', '/index.html') or host in ('localhost', '127.0.0.1', '[::1]'):
            return super().do_GET()

        def stamp(m):
            file = ROOT / m[2]
            return f'{m[1]}{m[2]}?v={file.stat().st_mtime_ns}"' if file.is_file() else m[0]

        html = re.sub(r'((?:src|href)=")((?:css|js|vendor)/[^"?]+)"', stamp, (ROOT / 'index.html').read_text('utf-8')).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(html)))
        self.end_headers()
        self.wfile.write(html)


def serve_https():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(CERT / 'server.crt', CERT / 'server.key')
    server = ThreadingHTTPServer(('', HTTPS_PORT), partial(Handler, directory=str(ROOT)))
    # The handshake waits for the connection's own thread: a slow one holds up nobody.
    server.socket = context.wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f'Also on https, port {HTTPS_PORT}: use it to test the Pencil')


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    print(f'Elaboramus on http://localhost:{port}, and on this computer\'s address for other devices')
    if (CERT / 'server.key').is_file():
        serve_https()
    try:
        ThreadingHTTPServer(('', port), partial(Handler, directory=str(ROOT))).serve_forever()
    except KeyboardInterrupt:
        pass
