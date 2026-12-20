import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { OneBotMediaResolver } from '../src/onebot/media-resolver.ts';
import { OneBotClient } from '../src/onebot/onebot-client.ts';
import { computeReconnectDelayMs } from '../src/onebot/onebot-connection.ts';

const TOKEN = 'synthetic-onebot-token';
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve };
}

async function wsFixture(onConn?: (socket: WebSocket) => void) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  if (onConn) server.on('connection', onConn);
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  return {
    server,
    url: `ws://127.0.0.1:${addr.port}`,
    async close() {
      for (const s of server.clients) s.terminate();
      await new Promise<void>((r, j) => server.close(e => (e ? j(e) : r())));
    },
  };
}

function wsAcceptHeader(key: string): string {
  return createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
}

test('OneBotClient processes different users in same group concurrently while serializing same-user events', async () => {
  const u1FirstStarted = deferred<void>();
  const u1FirstGate = deferred<void>();
  const u1SecondStarted = deferred<void>();
  const u2Started = deferred<void>();
  const u2Finished = deferred<void>();
  const u1SecondFinished = deferred<void>();
  const order: string[] = [];

  const f = await wsFixture();
  const client = new OneBotClient({
    url: f.url,
    token: TOKEN,
    onEvent: async raw => {
      const ev = raw as { seq: string };
      order.push(`start:${ev.seq}`);
      if (ev.seq === 'u1-a') {
        u1FirstStarted.resolve();
        await u1FirstGate.promise;
      } else if (ev.seq === 'u1-b') {
        u1SecondStarted.resolve();
        u1SecondFinished.resolve();
      } else if (ev.seq === 'u2-a') {
        u2Started.resolve();
        u2Finished.resolve();
      }
      order.push(`end:${ev.seq}`);
    },
  });

  try {
    await client.connect();
    const socket = [...f.server.clients][0]!;
    socket.send(JSON.stringify({ post_type: 'message', group_id: 101, user_id: 1, seq: 'u1-a' }));
    await u1FirstStarted.promise;

    socket.send(JSON.stringify({ post_type: 'message', group_id: 101, user_id: 1, seq: 'u1-b' }));
    socket.send(JSON.stringify({ post_type: 'message', group_id: 101, user_id: 2, seq: 'u2-a' }));

    await u2Finished.promise;
    assert.ok(!order.includes('start:u1-b'), 'same-user second event must wait for first event');

    u1FirstGate.resolve();
    await u1SecondFinished.promise;

    assert.ok(order.indexOf('end:u2-a') < order.indexOf('end:u1-a'));
    assert.ok(order.indexOf('end:u1-a') < order.indexOf('start:u1-b'));
  } finally {
    u1FirstGate.resolve();
    await client.close();
    await f.close();
  }
});

test('OneBotMediaResolver.loadImages resolves images concurrently and preserves result/warning order', async () => {
  const firstStarted = deferred<void>();
  const secondStarted = deferred<void>();
  const firstGate = deferred<void>();

  const resolver = new OneBotMediaResolver({
    client: {
      getMsg: async () => ({ ok: false, reason: 'unavailable' }),
      getImage: async file => {
        if (file === 'slow-png') {
          firstStarted.resolve();
          await firstGate.promise;
          return { ok: true, echo: 'e1', retcode: 0, data: { base64: `base64://${PNG_1X1.toString('base64')}` } };
        }
        if (file === 'fast-jpeg') {
          secondStarted.resolve();
          return { ok: true, echo: 'e2', retcode: 0, data: { base64: `base64://${JPEG_BYTES.toString('base64')}` } };
        }
        if (file === 'slow-bad') {
          firstStarted.resolve();
          await firstGate.promise;
          return { ok: true, echo: 'e3', retcode: 0, data: { base64: 'base64://bm90LWFuLWltYWdl' } };
        }
        return { ok: false, reason: 'rejected' };
      },
    },
    timeoutMs: 5_000,
  });

  const loadPromise = resolver.loadImages([
    { file: 'slow-png', source: 'current' },
    { file: 'fast-jpeg', source: 'reply' },
    { file: 'ignored-third', source: 'current' },
  ]);

  await firstStarted.promise;
  await secondStarted.promise;
  firstGate.resolve();

  const res = await loadPromise;
  assert.equal(res.warnings.length, 0);
  assert.equal(res.images.length, 2);
  assert.equal(res.images[0]!.mediaType, 'image/png');
  assert.equal(res.images[0]!.source, 'current');
  assert.equal(res.images[1]!.mediaType, 'image/jpeg');
  assert.equal(res.images[1]!.source, 'reply');

  const mixedGate = deferred<void>();
  const mixedFirstStarted = deferred<void>();
  const mixedResolver = new OneBotMediaResolver({
    client: {
      getMsg: async () => ({ ok: false, reason: 'unavailable' }),
      getImage: async file => {
        if (file === 'slow-bad') {
          mixedFirstStarted.resolve();
          await mixedGate.promise;
          return { ok: true, echo: 'e1', retcode: 0, data: { base64: 'base64://bm90LWFuLWltYWdl' } };
        }
        return { ok: true, echo: 'e2', retcode: 0, data: { base64: `base64://${JPEG_BYTES.toString('base64')}` } };
      },
    },
    timeoutMs: 5_000,
  });
  const mixedPromise = mixedResolver.loadImages([
    { file: 'slow-bad', source: 'current' },
    { file: 'fast-jpeg', source: 'reply' },
  ]);
  await mixedFirstStarted.promise;
  mixedGate.resolve();
  const mixed = await mixedPromise;
  assert.equal(mixed.images.length, 1);
  assert.equal(mixed.images[0]!.mediaType, 'image/jpeg');
  assert.equal(mixed.warnings.length, 1);
});

test('reconnect backoff increases exponentially up to cap, supports jitter, and resets after open', async () => {
  assert.equal(computeReconnectDelayMs({ reconnectMs: 20, maxReconnectMs: 100, attempt: 0, jitterRatio: 0.5, random: () => 1 }), 20);
  assert.equal(computeReconnectDelayMs({ reconnectMs: 20, maxReconnectMs: 100, attempt: 1 }), 40);
  assert.equal(computeReconnectDelayMs({ reconnectMs: 20, maxReconnectMs: 100, attempt: 2 }), 80);
  assert.equal(computeReconnectDelayMs({ reconnectMs: 20, maxReconnectMs: 100, attempt: 3 }), 100);
  assert.equal(computeReconnectDelayMs({ reconnectMs: 20, maxReconnectMs: 100, attempt: 1, jitterRatio: 0.25, random: () => 0 }), 30);
  assert.equal(computeReconnectDelayMs({ reconnectMs: 20, maxReconnectMs: 100, attempt: 1, jitterRatio: 0.25, random: () => 1 }), 50);

  let upgradeCount = 0;
  const reconnectedAfterFailures = deferred<void>();
  const reconnectedAfterSecondDrop = deferred<void>();
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer();
  const sockets = new Set<import('node:stream').Duplex>();

  server.on('upgrade', (req, socket, head) => {
    upgradeCount++;
    if (upgradeCount === 2 || upgradeCount === 3) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      wss.emit('connection', ws, req);
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  let connectedCount = 0;
  const client = new OneBotClient({
    url: `ws://127.0.0.1:${addr.port}`,
    token: TOKEN,
    reconnectMs: 15,
    maxReconnectMs: 60,
    onEvent: async () => undefined,
    onStatus: status => {
      if (status === 'connected') {
        connectedCount++;
        if (connectedCount === 2) reconnectedAfterFailures.resolve();
        if (connectedCount === 3) reconnectedAfterSecondDrop.resolve();
      }
    },
  });

  try {
    await client.connect();
    assert.equal(connectedCount, 1);

    for (const s of [...wss.clients]) s.terminate();
    await reconnectedAfterFailures.promise;
    assert.equal(upgradeCount, 4);

    for (const s of [...wss.clients]) s.terminate();
    await reconnectedAfterSecondDrop.promise;
    assert.equal(connectedCount, 3);
  } finally {
    await client.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
  }
});

test('WS heartbeat watchdog terminates unresponsive socket and triggers reconnect', async () => {
  let connIndex = 0;
  let sawPing = false;
  const pingReceived = deferred<void>();
  const reconnected = deferred<void>();
  const statuses: string[] = [];
  const rawSockets = new Set<import('node:stream').Duplex>();

  const server = createServer();
  server.on('upgrade', (req, socket) => {
    connIndex++;
    rawSockets.add(socket);
    socket.once('close', () => rawSockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    assert(typeof key === 'string');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAcceptHeader(key)}\r\n\r\n`,
    );
    if (connIndex === 1) {
      socket.on('data', chunk => {
        if ((chunk[0]! & 0x0f) === 0x09) {
          sawPing = true;
          pingReceived.resolve();
        }
      });
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr !== 'string');

  let connectedCount = 0;
  const client = new OneBotClient({
    url: `ws://127.0.0.1:${addr.port}`,
    token: TOKEN,
    reconnectMs: 15,
    heartbeatIntervalMs: 20,
    heartbeatTimeoutMs: 25,
    onEvent: async () => undefined,
    onStatus: status => {
      statuses.push(status);
      if (status === 'connected') {
        connectedCount++;
        if (connectedCount === 2) reconnected.resolve();
      }
    },
  });

  try {
    await client.connect();
    await pingReceived.promise;
    await reconnected.promise;
    assert.equal(sawPing, true);
    assert.ok(statuses.includes('heartbeat-timeout'));
    assert.ok(statuses.includes('disconnected'));
    assert.equal(connectedCount, 2);
  } finally {
    await client.close();
    for (const s of rawSockets) s.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
