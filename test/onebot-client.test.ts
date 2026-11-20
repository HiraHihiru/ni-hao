import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocketServer, type WebSocket } from 'ws';
import { groupScope } from '../src/agent/domain.ts';
import type { Question, SendResult } from '../src/agent/domain.ts';
import { OneBotClient } from '../src/onebot/onebot-client.ts';

function delivery(actual: SendResult, expected: { kind: SendResult['kind']; messageId?: string }, reason: string) {
  const { diagnostic, ...result } = actual; assert.deepEqual(result, expected); assert.equal(diagnostic?.reason, reason);
  if (reason !== 'unavailable') assert.match(diagnostic?.echo ?? '', /^onebot-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/);
}

const token = 'synthetic-onebot-token';
const question: Question = { key: '42:101:9', group: groupScope('101'), messageId: '9', text: 'synthetic question' };

type Fixture = {
  server: WebSocketServer;
  url: string;
  close: () => Promise<void>;
};

async function serverFixture(onConnection?: (socket: WebSocket) => void): Promise<Fixture> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  if (onConnection) server.on('connection', onConnection);
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP server address');
  return {
    server,
    url: `ws://127.0.0.1:${address.port}`,
    async close() {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function message(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    socket.once('message', data => {
      try {
        const value: unknown = JSON.parse(data.toString());
        if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected object');
        resolve(value as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
  });
}

test('validates endpoint and token before opening a connection', () => {
  const config = { token, onEvent: async () => undefined };
  assert.throws(() => new OneBotClient({ ...config, url: 'ws://example.org' }), /loopback/);
  assert.throws(() => new OneBotClient({ ...config, url: 'ws://user@127.0.0.1:8080' }), /user information/);
  assert.throws(() => new OneBotClient({ ...config, url: 'ws://127.0.0.1:8080/#fragment' }), /fragment/);
  assert.throws(() => new OneBotClient({ ...config, url: 'ws://127.0.0.1:8080/?access_token=synthetic' }), /query/);
  assert.throws(() => new OneBotClient({ ...config, url: 'ws://127.0.0.1:8080', token: '  ' }), /token/);
});

test('sends bearer authentication and delivers parsed events in order', async () => {
  const receivedAuth = deferred<string | undefined>();
  const first = deferred<void>();
  const releaseFirst = deferred<void>();
  const delivered: number[] = [];
  const second = deferred<void>();
  const fixture = await serverFixture();
  fixture.server.on('headers', (_headers, request) => receivedAuth.resolve(request.headers.authorization));
  const client = new OneBotClient({ url: fixture.url, token, onEvent: async raw => {
    const sequence = (raw as { sequence: number }).sequence;
    delivered.push(sequence);
    if (sequence === 1) {
      first.resolve();
      await releaseFirst.promise;
    }
    if (sequence === 2) second.resolve();
  }, actionTimeoutMs: 200 });
  try {
    await client.connect();
    assert.equal(await receivedAuth.promise, `Bearer ${token}`);
    const socket = [...fixture.server.clients][0]!;
    socket.send(JSON.stringify({ post_type: 'message', sequence: 1 }));
    await first.promise;
    socket.send(JSON.stringify({ post_type: 'message', sequence: 2 }));
    socket.send('{malformed');
    releaseFirst.resolve();
    await second.promise;
  } finally {
    releaseFirst.resolve();
    await client.close();
    await fixture.close();
  }
  assert.deepEqual(delivered, [1, 2]);
});

test('emits the OneBot reply action and confirms a valid response while an event callback is blocked', async () => {
  const eventStarted = deferred<void>();
  const releaseEvent = deferred<void>();
  const fixture = await serverFixture();
  const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => {
    eventStarted.resolve();
    await releaseEvent.promise;
  }, actionTimeoutMs: 200 });
  try {
    await client.connect();
    const socket = [...fixture.server.clients][0]!;
    socket.send(JSON.stringify({ post_type: 'message' }));
    await eventStarted.promise;
    const outgoingPromise = message(socket);
    const resultPromise = client.send(question, 'synthetic answer');
    const outgoing = await outgoingPromise;
    assert.equal(outgoing.action, 'send_group_msg');
    assert.deepEqual(outgoing.params, { group_id: '101', message: [
      { type: 'reply', data: { id: '9' } },
      { type: 'text', data: { text: 'synthetic answer' } },
    ] });
    assert.equal(typeof outgoing.echo, 'string');
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 88 }, echo: outgoing.echo }));
    delivery(await resultPromise, { kind: 'confirmed', messageId: '88' }, 'acknowledged');
  } finally {
    releaseEvent.resolve();
    await client.close();
    await fixture.close();
  }
});

test('classifies definite rejection, malformed correlation, timeout and pre-send disconnection', async t => {
  await t.test('definite rejection is failed', async () => {
    const fixture = await serverFixture();
    const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => undefined, actionTimeoutMs: 100 });
    try {
      await client.connect();
      const socket = [...fixture.server.clients][0]!;
      const outgoingPromise = message(socket);
      const result = client.send(question, 'answer');
      const outgoing = await outgoingPromise;
      socket.send(JSON.stringify({ status: 'failed', retcode: 100, echo: outgoing.echo }));
      delivery(await result, { kind: 'failed' }, 'rejected');
    } finally { await client.close(); await fixture.close(); }
  });

  await t.test('malformed correlated response is unknown', async () => {
    const fixture = await serverFixture();
    const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => undefined, actionTimeoutMs: 100 });
    try {
      await client.connect();
      const socket = [...fixture.server.clients][0]!;
      const outgoingPromise = message(socket);
      const result = client.send(question, 'answer');
      const outgoing = await outgoingPromise;
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: {}, echo: outgoing.echo }));
      delivery(await result, { kind: 'unknown' }, 'invalid-ack');
    } finally { await client.close(); await fixture.close(); }
  });

  await t.test('response timeout is unknown and does not retry', async () => {
    const fixture = await serverFixture();
    let actions = 0;
    fixture.server.on('connection', socket => socket.on('message', () => { actions++; }));
    const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => undefined, actionTimeoutMs: 25 });
    try {
      await client.connect();
      delivery(await client.send(question, 'answer'), { kind: 'unknown' }, 'timeout');
      assert.equal(actions, 1);
    } finally { await client.close(); await fixture.close(); }
  });

  await t.test('already disconnected is failed', async () => {
    const fixture = await serverFixture();
    const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => undefined });
    try { delivery(await client.send(question, 'answer'), { kind: 'failed' }, 'unavailable'); }
    finally { await client.close(); await fixture.close(); }
  });
});

test('connection loss makes an in-flight send unknown and reconnects without resending it', async () => {
  const reconnected = deferred<void>();
  let connections = 0;
  let connectedStatuses = 0;
  let actions = 0;
  const fixture = await serverFixture(socket => {
    connections++;
    socket.on('message', () => {
      actions++;
      if (connections === 1) socket.close();
    });
  });
  const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => undefined, actionTimeoutMs: 200, reconnectMs: 5,
    onStatus: status => {
      if (status === 'connected' && ++connectedStatuses === 2) reconnected.resolve();
    },
  });
  try {
    await client.connect();
    delivery(await client.send(question, 'answer'), { kind: 'unknown' }, 'disconnected');
    await reconnected.promise;
    assert.equal(actions, 1);
    const socket = [...fixture.server.clients].find(candidate => candidate.readyState === candidate.OPEN)!;
    const outgoingPromise = message(socket);
    const result = client.send(question, 'second answer');
    const outgoing = await outgoingPromise;
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: '90' }, echo: outgoing.echo }));
    delivery(await result, { kind: 'confirmed', messageId: '90' }, 'acknowledged');
  } finally { await client.close(); await fixture.close(); }
});

test('close during reconnect wait cancels future attempts', async () => {
  const waiting = deferred<void>();
  let connections = 0;
  const fixture = await serverFixture(socket => {
    connections++;
    if (connections === 1) socket.close();
  });
  const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => undefined, reconnectMs: 30,
    onStatus: status => { if (status === 'reconnect-wait') waiting.resolve(); },
  });
  try {
    await client.connect();
    await waiting.promise;
    await client.close();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(connections, 1);
    await assert.rejects(client.connect(), /closed/);
  } finally { await client.close(); await fixture.close(); }
});

test('malformed JSON and rejected event callbacks are harmless to later action responses', async () => {
  const fixture = await serverFixture();
  const statuses: string[] = [];
  const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => { throw new Error('synthetic callback failure'); },
    onStatus: status => statuses.push(status), actionTimeoutMs: 100 });
  try {
    await client.connect();
    const socket = [...fixture.server.clients][0]!;
    socket.send('{bad json');
    socket.send(JSON.stringify({ post_type: 'notice' }));
    const outgoingPromise = message(socket);
    const result = client.send(question, 'answer');
    const outgoing = await outgoingPromise;
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 91 }, echo: outgoing.echo }));
    delivery(await result, { kind: 'confirmed', messageId: '91' }, 'acknowledged');
    assert(statuses.includes('invalid-message'));
  } finally { await client.close(); await fixture.close(); }
});

test('close cancels and drains an active cooperative event callback', async () => {
  const fixture = await serverFixture(); const started = deferred<void>(); let finished = false;
  const client = new OneBotClient({ url: fixture.url, token, onEvent: async (_raw, signal) => {
    started.resolve();
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    finished = true;
  } });
  try {
    await client.connect(); [...fixture.server.clients][0]!.send(JSON.stringify({ post_type: 'notice' })); await started.promise;
    await client.close(); assert.equal(finished, true);
  } finally { await client.close(); await fixture.close(); }
});

test('pending client close, write failure and duplicate acknowledgements keep one terminal result', async () => {
  for (const mode of ['close', 'write-callback', 'write-throw', 'duplicate'] as const) {
    const fixture = await serverFixture();
    const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => undefined, actionTimeoutMs: 100 });
    try {
      await client.connect();
      const socket = [...fixture.server.clients][0]!;
      if (mode === 'write-callback' || mode === 'write-throw') {
        const outbound = (client as unknown as { socket: WebSocket }).socket;
        outbound.send = ((_payload: unknown, callback: (error: Error) => void) => { if (mode === 'write-throw') throw new Error('PRIVATE_WRITE_CANARY'); callback(new Error('PRIVATE_WRITE_CANARY')); }) as typeof outbound.send;
        const result = await client.send(question, 'answer'); delivery(result, { kind: 'unknown' }, 'write-error'); assert(!JSON.stringify(result).includes('PRIVATE_WRITE_CANARY'));
      } else {
        const outgoingPromise = message(socket); const pending = client.send(question, 'answer'); const outgoing = await outgoingPromise;
        if (mode === 'close') { await client.close(); delivery(await pending, { kind: 'unknown' }, 'closed'); }
        else {
          const ack = JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 99 }, echo: outgoing.echo });
          socket.send(ack); socket.send(ack);
          delivery(await pending, { kind: 'confirmed', messageId: '99' }, 'acknowledged');
          assert.equal((client as unknown as { pending: Map<string, unknown> }).pending.size, 0);
        }
      }
    } finally { await client.close(); await fixture.close(); }
  }
});

test('unassignable malformed JSON and late acknowledgement never resolve another action or resend', async () => {
  const fixture = await serverFixture(); let actions = 0;
  fixture.server.on('connection', socket => socket.on('message', () => actions++));
  const client = new OneBotClient({ url: fixture.url, token, onEvent: async () => undefined, actionTimeoutMs: 25 });
  try {
    await client.connect(); const socket = [...fixture.server.clients][0]!;
    const outgoingPromise = message(socket); const pending = client.send(question, 'answer'); const outgoing = await outgoingPromise;
    socket.send('{unassignable');
    const result = await pending; delivery(result, { kind: 'unknown' }, 'timeout'); assert.equal(result.diagnostic?.echo, outgoing.echo);
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 }, echo: outgoing.echo }));
    const nextOutgoingPromise = message(socket); const next = client.send(question, 'explicit next action'); const nextOutgoing = await nextOutgoingPromise;
    socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 2 }, echo: nextOutgoing.echo }));
    delivery(await next, { kind: 'confirmed', messageId: '2' }, 'acknowledged'); assert.equal(actions, 2);
  } finally { await client.close(); await fixture.close(); }
});
