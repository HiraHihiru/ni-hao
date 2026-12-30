import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createConnection } from 'node:net';
import { z } from 'zod';

const localPath = z.string().min(1).max(1024).refine(value => isAbsolute(value) && !/^(?:\\\\|\/\/)/.test(value) && !/[\x00-\x1f]/.test(value) && !value.includes('://'), 'Expected absolute local path');
const serviceSchema = z.object({ id: z.enum(['qq', 'napcat', 'phoenix', 'onebot']), required: z.boolean(), installRoot: localPath.optional(), executablePath: localPath.optional(), launcherPath: localPath.optional(), workingDirectory: localPath.optional(), logDirectory: localPath.optional(), qrImagePath: localPath.optional(), storageDirectory: localPath.optional(), probe: z.object({ kind: z.literal('tcp'), host: z.enum(['127.0.0.1', '::1']), port: z.number().int().min(1).max(65535) }).strict().optional() }).strict();
const serviceInventorySchema = z.object({ schemaVersion: z.literal(1), services: z.array(serviceSchema).min(1).max(4) }).strict().refine(value => new Set(value.services.map(service => service.id)).size === value.services.length, 'Duplicate service');

const pathCheckKeys = ['installRoot', 'executablePath', 'launcherPath', 'workingDirectory', 'logDirectory', 'qrImagePath', 'storageDirectory'] as const;

type PreflightObservation = { service: string; check: string; status: string; informational?: boolean };
type TcpProbeFn = (host: string, port: number) => Promise<'reachable' | 'unreachable'>;

function probe(host: string, port: number): Promise<'reachable' | 'unreachable'> {
  return new Promise(resolve => {
    const socket = createConnection({ host, port });
    const finish = (status: 'reachable' | 'unreachable') => { clearTimeout(timer); socket.destroy(); resolve(status); };
    const timer = setTimeout(() => finish('unreachable'), 1000);
    socket.once('connect', () => finish('reachable')); socket.once('error', () => finish('unreachable'));
  });
}

async function checkService(
  service: z.infer<typeof serviceSchema>,
  probeTcp: TcpProbeFn,
): Promise<{ observations: PreflightObservation[]; ready: boolean }> {
  const pathEntries = pathCheckKeys.flatMap(key => {
    const path = service[key];
    return path ? [{ key, path }] : [];
  });
  if (pathEntries.length === 0 && !service.probe) {
    return {
      observations: [{ service: service.id, check: 'configured', status: 'not-configured' }],
      ready: !service.required,
    };
  }
  const [pathResults, tcpStatus] = await Promise.all([
    Promise.all(pathEntries.map(async ({ key, path }) => {
      let status = 'missing';
      try {
        const info = await stat(path);
        status = (key === 'executablePath' || key === 'launcherPath' || key === 'qrImagePath' ? info.isFile() : info.isDirectory()) ? 'present' : 'missing';
      } catch (error) {
        status = error && typeof error === 'object' && 'code' in error && ['ENOENT', 'ENOTDIR'].includes(String(error.code)) ? 'missing' : 'unknown';
      }
      const informational = key === 'qrImagePath' || key === 'logDirectory';
      const observation: PreflightObservation = { service: service.id, check: key, status, ...(informational ? { informational } : {}) };
      const ok = !service.required || informational || status === 'present';
      return { observation, ok };
    })),
    service.probe ? probeTcp(service.probe.host, service.probe.port) : Promise.resolve(null),
  ]);
  const observations = pathResults.map(item => item.observation);
  let ready = pathResults.every(item => item.ok);
  if (tcpStatus !== null) {
    observations.push({ service: service.id, check: 'tcp', status: tcpStatus });
    if (service.required && tcpStatus !== 'reachable') ready = false;
  }
  return { observations, ready };
}

export async function servicesPreflight(filename: string, deps?: { probe?: TcpProbeFn }) {
  if (!isAbsolute(filename) || /^(?:\\\\|\/\/)/.test(filename)) throw new Error('Inventory requires an absolute local path');
  let inventory: z.infer<typeof serviceInventorySchema>;
  try {
    if ((await stat(filename)).size > 32768) throw new Error('Inventory exceeds byte limit');
    inventory = serviceInventorySchema.parse(JSON.parse(await readFile(filename, 'utf8')));
  } catch {
    throw new Error('Invalid service inventory');
  }
  const probeTcp = deps?.probe ?? probe;
  const serviceResults = await Promise.all(inventory.services.map(service => checkService(service, probeTcp)));
  const observations = serviceResults.flatMap(result => result.observations);
  const ready = serviceResults.every(result => result.ready);
  return { schemaVersion: 1, readOnly: true, ready, scope: 'declared-static-paths-and-tcp-only', qqLogin: 'not-checked', messageDelivery: 'not-checked', modelAndSearch: 'not-checked', observations };
}
