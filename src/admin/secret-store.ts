import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface SecretCipher {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

export function isValidSecretId(value: string): boolean {
  if (value.length < 1 || value.length > 64) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const isLower = code >= 0x61 && code <= 0x7a;
    const isDigit = code >= 0x30 && code <= 0x39;
    const isPunct = code === 0x5f || code === 0x2d;
    if (!isLower && !isDigit && !isPunct) return false;
  }
  return true;
}

function assertValidSecretId(secretId: string): string {
  if (!isValidSecretId(secretId)) {
    throw new Error('Invalid secretId: expected 1..64 chars of [a-z0-9_-]');
  }
  return secretId;
}

function assertBase64Payload(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Empty base64 payload');
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    const isUpper = code >= 0x41 && code <= 0x5a;
    const isLower = code >= 0x61 && code <= 0x7a;
    const isDigit = code >= 0x30 && code <= 0x39;
    const isB64 = code === 0x2b || code === 0x2f || code === 0x3d;
    if (!isUpper && !isLower && !isDigit && !isB64) {
      throw new Error('Invalid base64 ciphertext');
    }
  }
  return trimmed;
}

function runPowerShellStdin(script: string): Promise<string> {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Windows DPAPI is only available on Windows'));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '-'],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', chunk => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr.on('data', chunk => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.once('error', rejectPromise);
    child.once('close', code => {
      if (code !== 0) {
        const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
        rejectPromise(new Error(errText || `PowerShell DPAPI exited with code ${code ?? 1}`));
        return;
      }
      resolvePromise(Buffer.concat(stdoutChunks).toString('utf8').trim());
    });
    child.stdin.end(script, 'utf8');
  });
}

export function createWindowsDpapiCipher(): SecretCipher {
  return {
    async encrypt(plaintext: string): Promise<string> {
      const payloadB64 = Buffer.from(plaintext, 'utf8').toString('base64');
      const script = [
        "$ErrorActionPreference = 'Stop'",
        'Add-Type -AssemblyName System.Security',
        `$bytes = [Convert]::FromBase64String('${payloadB64}')`,
        '$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Out.WriteLine([Convert]::ToBase64String($protected))',
      ].join('\n');
      return assertBase64Payload(await runPowerShellStdin(script));
    },
    async decrypt(ciphertext: string): Promise<string> {
      const safeB64 = assertBase64Payload(ciphertext);
      const script = [
        "$ErrorActionPreference = 'Stop'",
        'Add-Type -AssemblyName System.Security',
        `$bytes = [Convert]::FromBase64String('${safeB64}')`,
        '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Out.WriteLine([Convert]::ToBase64String($plain))',
      ].join('\n');
      const plainB64 = await runPowerShellStdin(script);
      return Buffer.from(plainB64, 'base64').toString('utf8');
    },
  };
}

export function maskSecretHint(secret: string): string {
  if (secret.length >= 8) {
    return `${secret.slice(0, 3)}****${secret.slice(-4)}`;
  }
  return '****';
}

export function secretFilePath(workspaceDir: string, secretId: string): string {
  const safeId = assertValidSecretId(secretId);
  return join(workspaceDir, 'secrets', `${safeId}.dpapi`);
}

export async function writeEncryptedSecret(
  workspaceDir: string,
  secretId: string,
  plaintext: string,
  cipher: SecretCipher,
): Promise<void> {
  const targetPath = secretFilePath(workspaceDir, secretId);
  mkdirSync(dirname(targetPath), { recursive: true });
  const encrypted = await cipher.encrypt(plaintext);
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${encrypted}\n`, 'utf8');
  try {
    renameSync(tmpPath, targetPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

export async function readEncryptedSecret(
  workspaceDir: string,
  secretId: string,
  cipher: SecretCipher,
): Promise<string | undefined> {
  const targetPath = secretFilePath(workspaceDir, secretId);
  if (!existsSync(targetPath)) return undefined;
  const ciphertext = readFileSync(targetPath, 'utf8').trim();
  if (!ciphertext) return undefined;
  return cipher.decrypt(ciphertext);
}

export function deleteEncryptedSecret(workspaceDir: string, secretId: string): void {
  rmSync(secretFilePath(workspaceDir, secretId), { force: true });
}
