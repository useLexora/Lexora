import http.client
import json
import os
import signal
import socket
import sys


request = json.loads(os.environ.pop('LEXORA_PREVIEW'))
loopback = '127.0.0.1'
limit = request['limit']


def emit(metadata, body=b''):
    sys.stdout.buffer.write(json.dumps(metadata).encode() + b'\n' + body)
    sys.stdout.buffer.flush()


def listener(port, client_port=None):
    address = f'0100007F:{port:04X}'
    peer = f'0100007F:{client_port:04X}' if client_port else None
    found = []
    with open('/proc/net/tcp') as table:
        for line in table:
            fields = line.split()
            if fields[1] != address or fields[7] != str(os.getuid()):
                continue
            if fields[3] == '0A' and fields[9] != '0':
                found.append(fields[9])
            if fields[3] == '01' and fields[2] == peer:
                peer = None
    if len(found) != 1 or peer:
        raise ValueError()
    with open('/proc/sys/kernel/random/boot_id') as boot:
        return boot.read().strip() + ':' + found[0]


def fetch():
    port = request['port']
    identity = listener(port)
    if identity != request.get('identity', identity):
        raise ValueError()
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as channel:
        channel.settimeout(8)
        channel.connect((loopback, port))
        if listener(port, channel.getsockname()[1]) != identity:
            raise ValueError()
        client = http.client.HTTPConnection(loopback, port)
        client.sock = channel
        headers = {'Connection': 'close', 'Accept': request['accept']}
        if 'key' in request:
            headers['X-Lexora-Preview'] = request['key']
        client.request(request['method'], request['path'], headers=headers)
        with client.getresponse() as response:
            if response.getheader('Content-Encoding', 'identity') != 'identity':
                raise ValueError()
            length = response.length
            if length is not None and length > limit:
                sys.exit(4)
            body = response.read(limit + 1)
            if len(body) > limit:
                sys.exit(4)
            if length is not None and length != len(body):
                raise ValueError()
            emit({'identity': identity, 'status': response.status,
                  'type': response.getheader('Content-Type', 'application/octet-stream')}, body)


def serve():
    import http.server
    import stat
    import urllib.parse

    types = {
        'html': 'text/html; charset=utf-8', 'css': 'text/css; charset=utf-8',
        'js': 'text/javascript', 'mjs': 'text/javascript', 'json': 'application/json',
        'txt': 'text/plain; charset=utf-8', 'wasm': 'application/wasm',
        'webmanifest': 'application/manifest+json', 'svg': 'image/svg+xml',
        'png': 'image/png', 'jpeg': 'image/jpeg', 'jpg': 'image/jpeg',
        'gif': 'image/gif', 'webp': 'image/webp', 'avif': 'image/avif', 'ico': 'image/x-icon',
        'woff': 'font/woff', 'woff2': 'font/woff2', 'ttf': 'font/ttf', 'otf': 'font/otf',
    }

    def asset(path):
        name = urllib.parse.unquote(path.split('?', 1)[0], errors='strict')
        if os.getcwd() != request['root']:
            raise ValueError()
        if name.endswith('/'):
            name += 'index.html'
        segments = name[1:].split('/')
        if not name.startswith('/') or any(not s or s.startswith('.') or '\\' in s for s in segments):
            raise ValueError()
        media = types[os.path.splitext(segments[-1])[1][1:].lower()]
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open('.', flags | os.O_DIRECTORY)
        try:
            for part in segments[:-1]:
                child = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
                os.close(fd)
                fd = child
            with os.fdopen(os.open(segments[-1], flags, dir_fd=fd), 'rb') as file:
                info = os.fstat(file.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
                    raise ValueError()
                data = file.read(limit + 1)
                if len(data) > limit or os.getcwd() != request['root']:
                    raise ValueError()
                return media, data
        finally:
            os.close(fd)

    class Handler(http.server.BaseHTTPRequestHandler):
        timeout = 3

        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.headers.get('X-Lexora-Preview') != request['key']:
                return self.send_error(403)
            try:
                media, data = asset(self.path)
            except (KeyError, ValueError, OSError):
                return self.send_error(404)
            self.send_response(200)
            self.send_header('Content-Type', media)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            if self.command == 'GET':
                self.wfile.write(data)

        do_HEAD = do_GET

    with http.server.HTTPServer((loopback, 0), Handler) as server:
        port = server.server_port
        emit({'port': port, 'identity': listener(port)})
        server.serve_forever()


try:
    if request['action'] == 'serve':
        signal.alarm(request['seconds'])
        serve()
    else:
        signal.alarm(15)
        fetch()
except (OSError, ValueError, http.client.HTTPException):
    sys.exit(3)
