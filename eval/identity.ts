import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export const appRoot = resolve(import.meta.dirname, '..');
export const digest = (value: unknown): string => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export function sourceIdentity(root = appRoot) {
  const paths: string[] = [];
  const collect = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'outputs' || entry.name === '.git') continue;
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('SOURCE_SYMLINK');
      if (entry.isDirectory()) collect(path);
      else if (entry.isFile() && /\.(ts|mjs|json)$/.test(entry.name)) paths.push(path);
    }
  };
  for (const directory of ['src', 'eval', 'scenario-pilot']) collect(join(root, directory));
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json']) paths.push(join(root, name));
  const hashes = Object.fromEntries(paths.sort().map(path => [relative(root, path).replaceAll('\\', '/'), digest(readFileSync(path))]));
  const candidateHashes = Object.fromEntries(Object.entries(hashes).filter(([path]) => path.startsWith('src/') || ['package.json', 'package-lock.json', 'tsconfig.json'].includes(path)));
  return { hashes, digest: digest(hashes), candidateDigest: digest(candidateHashes) };
}
export function endpointFingerprint(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)) throw new Error('INVALID_ENDPOINT');
  return digest(url.href.replace(/\/$/, ''));
}
