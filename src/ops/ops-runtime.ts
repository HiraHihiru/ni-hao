import { z } from 'zod';
import { finalizeStoppedRuntime } from '../knowledge/store.ts';

const identitySchema = z.object({
  instanceId: z.string().min(1).max(200), pid: z.number().int().positive(),
  processIdentity: z.string().min(1).max(150), databasePathHash: z.string().regex(/^[a-f0-9]{64}$/u),
  managedStartupId: z.string().uuid(),
});

try {
  const [operation, database, encoded, ...extra] = process.argv.slice(2);
  if (operation !== 'finalize-stop' || !database || !encoded || encoded.length > 8192 || extra.length) throw new Error();
  const identity = identitySchema.parse(JSON.parse(encoded));
  console.log(JSON.stringify(finalizeStoppedRuntime(database, identity)));
} catch {
  console.log(JSON.stringify({ kind: 'unavailable' }));
  process.exitCode = 1;
}
