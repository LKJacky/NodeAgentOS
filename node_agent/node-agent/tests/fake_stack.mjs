// The fake stack both doors are tested against: it echoes the headers it was given, streams SSE slowly
// enough to tell a pipe from a buffer, and answers upgrades. Nothing here depends on the internet.
import { once } from 'node:events';
import { createServer } from 'node:http';

/**
 * A stand-in for the stack: it echoes the headers it was given (so the tests can see what was
 * forwarded), streams SSE slowly enough to tell a pipe from a buffer, and answers upgrades.
 */
export async function fakeStack() {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('data: one\n\n');
      setTimeout(() => {
        res.write('data: two\n\n');
        res.end();
      }, 250);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ path: req.url, headers: req.headers }));
  });
  server.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, headers: req.headers });
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n',
    );
    socket.on('data', (chunk) => socket.write(chunk));
  });
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    server,
    seen,
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(resolve);
      }),
  };
}

/** The `set-cookie` of a response, whether the client exposes one or many. */
export function setCookie(response) {
  const many = response.headers.getSetCookie?.() ?? [];
  return many[0] ?? response.headers.get('set-cookie') ?? '';
}

/** Read a whole response body as text. */
export async function text(response) {
  return response.text();
}
