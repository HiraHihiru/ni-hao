import { appendFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const mode = process.env.QQBOT_VERIFY_NETWORK ?? 'strict';
const local = host => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(String(host).toLowerCase());
function observe(action, host) {
  const allowed = mode === 'loopback' && local(host);
  if (process.env.QQBOT_VERIFY_NETWORK_LOG) appendFileSync(process.env.QQBOT_VERIFY_NETWORK_LOG, JSON.stringify({ action, host: String(host), allowed, mode, command: process.env.QQBOT_VERIFY_COMMAND ?? 'doctor' }) + '\n');
  if (!allowed) throw new Error(`Verification blocked ${action} outside its allowed network scope`);
}

const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' && first !== null ? first.host ?? first.hostname ?? 'localhost' : typeof first === 'number' ? typeof args[1] === 'string' ? args[1] : 'localhost' : 'non-TCP-endpoint';
  observe('tcp', host);
  return Reflect.apply(connect, this, args);
};
const fetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  observe('fetch', new URL(input instanceof Request ? input.url : String(input)).hostname);
  return fetch(input, init);
};
syncBuiltinESMExports();
