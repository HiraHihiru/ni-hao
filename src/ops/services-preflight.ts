import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createConnection } from 'node:net';
import { z } from 'zod';

const localPath = z.string().min(1).max(1024).refine(value => isAbsolute(value) && !/^(?:\\\\|\/\/)/.test(value) && !/[\x00-\x1f]/.test(value) && !value.includes('://'), 'Expected absolute local path');
const serviceSchema = z.object({ id: z.enum(['qq', 'napcat', 'phoenix', 'onebot']), required: z.boolean(), installRoot: localPath.optional(), executablePath: localPath.optional(), launcherPath: localPath.optional(), workingDirectory: localPath.optional(), logDirectory: localPath.optional(), qrImagePath: localPath.optional(), storageDirectory: localPath.optional(), probe: z.object({ kind: z.literal('tcp'), host: z.enum(['127.0.0.1', '::1']), port: z.number().int().min(1).max(65535) }).strict().optional() }).strict();
export const serviceInventorySchema = z.object({ schemaVersion: z.literal(1), services: z.array(serviceSchema).min(1).max(4) }).strict().refine(value => new Set(value.services.map(service => service.id)).size === value.services.length, 'Duplicate service');

function probe(host: string, port: number): Promise<'reachable' | 'unreachable'> {
  return new Promise(resolve => {
    const socket = createConnection({ host, port });
    const finish = (status: 'reachable' | 'unreachable') => { clearTimeout(timer); socket.destroy(); resolve(status); };
    const timer = setTimeout(() => finish('unreachable'), 1000);
    socket.once('connect', () => finish('reachable')); socket.once('error', () => finish('unreachable'));
  });
}

export async function servicesPreflight(filename: string) {
  if (!isAbsolute(filename) || /^(?:\\\\|\/\/)/.test(filename)) throw new Error('Inventory requires an absolute local path');
  let inventory: z.infer<typeof serviceInventorySchema>;
  try { if (statSync(filename).size > 32768) throw new Error('Inventory exceeds byte limit'); inventory = serviceInventorySchema.parse(JSON.parse(readFileSync(filename, 'utf8'))); } catch { throw new Error('Invalid service inventory'); }
  const observations: { service: string; check: string; status: string; informational?: boolean }[] = [];
  let ready = true;
  for (const service of inventory.services) {
    let checked = false;
    for (const key of ['installRoot', 'executablePath', 'launcherPath', 'workingDirectory', 'logDirectory', 'qrImagePath', 'storageDirectory'] as const) {
      const path = service[key]; if (!path) continue;
      checked = true;
      let status = 'missing';
      try { const stat = statSync(path); status = (key === 'executablePath' || key === 'launcherPath' || key === 'qrImagePath' ? stat.isFile() : stat.isDirectory()) ? 'present' : 'missing'; } catch (error) { status = error && typeof error === 'object' && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code)) ? 'missing' : 'unknown'; }
      const informational = key === 'qrImagePath' || key === 'logDirectory';
      observations.push({ service: service.id, check: key, status, ...(informational ? { informational } : {}) });
      if (service.required && !informational && status !== 'present') ready = false;
    }
    if (service.probe) {
      checked = true;
      const status = await probe(service.probe.host, service.probe.port);
      observations.push({ service: service.id, check: 'tcp', status });
      if (service.required && status !== 'reachable') ready = false;
    }
    if (!checked) { observations.push({ service: service.id, check: 'configured', status: 'not-configured' }); if (service.required) ready = false; }
  }
  return { schemaVersion: 1, readOnly: true, ready, scope: 'declared-static-paths-and-tcp-only', qqLogin: 'not-checked', messageDelivery: 'not-checked', modelAndSearch: 'not-checked', observations };
}
