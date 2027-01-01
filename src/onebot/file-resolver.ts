import { lstat, readFile } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import type { GroupFileLoadResult, GroupScope, IncomingFileRef } from '../agent/domain.ts';
import { maxBytesForExtension, SUPPORTED_GROUP_FILE_EXTENSIONS } from '../knowledge/file-parser.ts';
import { PublicHttpFetcher, PublicWebError } from '../knowledge/http-fetcher.ts';
import type { OneBotClient } from './onebot-client.ts';

const DEFAULT_FILE_TIMEOUT_MS = 30_000;
const TENCENT_FILE_HOSTS = ['qq.com', 'qpic.cn', 'qq.com.cn', 'gtimg.cn', 'myqcloud.com'] as const;

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return /^https?:\/\//iu.test(trimmed) ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timeoutResult(fileName: string): GroupFileLoadResult {
  return {
    ok: false,
    code: 'timeout',
    message: `群文件“${fileName}”获取超时（客户端可能仍在后台拉取缓存），请稍等片刻后重试。`,
  };
}

async function readSafeLocalFile(
  filePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; code: 'too-large' } | undefined> {
  if (signal?.aborted) return undefined;
  if (!filePath || filePath.includes('\0') || filePath.startsWith('\\\\') || filePath.startsWith('//') || !isAbsolute(filePath)) {
    return undefined;
  }
  try {
    const stat = await lstat(filePath);
    if (signal?.aborted) return undefined;
    if (!stat.isFile() || stat.size <= 0) return undefined;
    if (stat.size > maxBytes) return { ok: false, code: 'too-large' };
    const raw = await readFile(filePath, signal ? { signal } : undefined);
    const bytes = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
      ? new Uint8Array(raw.buffer)
      : new Uint8Array(raw);
    if (bytes.byteLength <= 0) return undefined;
    if (bytes.byteLength > maxBytes) return { ok: false, code: 'too-large' };
    return { ok: true, bytes };
  } catch {
    return undefined;
  }
}

function decodeBase64File(raw: string, maxBytes: number): { ok: true; bytes: Uint8Array } | { ok: false; code: 'too-large' } | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const payload = trimmed.startsWith('base64://') ? trimmed.slice('base64://'.length) : trimmed;
  const maxChars = Math.ceil(maxBytes * 4 / 3) + 64;
  if (payload.length > maxChars) return { ok: false, code: 'too-large' };
  const bytes = new Uint8Array(Buffer.from(payload, 'base64'));
  if (bytes.byteLength <= 0) return undefined;
  if (bytes.byteLength > maxBytes) return { ok: false, code: 'too-large' };
  return { ok: true, bytes };
}

export async function loadOneBotGroupFile(options: {
  client: Pick<OneBotClient, 'getFile' | 'getGroupFileUrl'>;
  fetcher: PublicHttpFetcher;
  group: GroupScope;
  ref: IncomingFileRef;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<GroupFileLoadResult> {
  const maxBytes = maxBytesForExtension(extname(options.ref.name));
  if (maxBytes === undefined) {
    return {
      ok: false,
      code: 'unsupported-format',
      message: `暂不支持读取该群文件格式（仅支持 ${SUPPORTED_GROUP_FILE_EXTENSIONS.join(' / ')}）。`,
    };
  }
  if (options.ref.size !== undefined && options.ref.size > maxBytes) {
    return {
      ok: false,
      code: 'too-large',
      message: `群文件“${options.ref.name}”体积超过限制（该格式上限 ${Math.round(maxBytes / (1024 * 1024))} MiB）。`,
    };
  }

  if (options.signal?.aborted) return timeoutResult(options.ref.name);

  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_FILE_TIMEOUT_MS);
  let candidateUrl = httpUrl(options.ref.url);
  let timedOut = false;

  try {
    const info = await options.client.getFile(options.ref.fileId);
    if (options.signal?.aborted) return timeoutResult(options.ref.name);
    if (!info.ok && info.reason === 'timeout') {
      timedOut = true;
    } else if (info.ok && isRecord(info.data)) {
      if (typeof info.data.file === 'string') {
        const local = await readSafeLocalFile(info.data.file, maxBytes, options.signal);
        if (local?.ok) return { ok: true, bytes: local.bytes, fileName: options.ref.name };
        if (local) return { ok: false, code: 'too-large', message: `群文件“${options.ref.name}”体积超过上限。` };
      }
      if (options.signal?.aborted) return timeoutResult(options.ref.name);
      if (typeof info.data.base64 === 'string') {
        const decoded = decodeBase64File(info.data.base64, maxBytes);
        if (decoded?.ok) return { ok: true, bytes: decoded.bytes, fileName: options.ref.name };
        if (decoded) return { ok: false, code: 'too-large', message: `群文件“${options.ref.name}”体积超过上限。` };
      }
      const remoteUrl = httpUrl(info.data.url);
      if (remoteUrl) {
        candidateUrl = remoteUrl;
      }
    }
  } catch {
    // Fall back to get_group_file_url below
  }

  if (options.signal?.aborted) return timeoutResult(options.ref.name);

  if (!candidateUrl) {
    try {
      const fallback = await options.client.getGroupFileUrl(options.group, options.ref.fileId, options.ref.busid);
      if (!fallback.ok && fallback.reason === 'timeout') {
        timedOut = true;
      } else if (fallback.ok && isRecord(fallback.data)) {
        const remoteUrl = httpUrl(fallback.data.url);
        if (remoteUrl) candidateUrl = remoteUrl;
      }
    } catch {
      // Handled below
    }
  }

  if (options.signal?.aborted) return timeoutResult(options.ref.name);

  if (!candidateUrl) {
    if (timedOut) return timeoutResult(options.ref.name);
    return {
      ok: false,
      code: 'expired',
      message: `未能获取群文件“${options.ref.name}”（可能缓存已过期或 NapCat 未启用文件接口），请重新发送文件后再试。`,
    };
  }

  try {
    const downloaded = await options.fetcher.fetchBinaryByDeadline(
      candidateUrl,
      deadline,
      { maxBytes, allowedHosts: TENCENT_FILE_HOSTS },
      options.signal,
    );
    if (downloaded.bytes.byteLength <= 0) {
      return { ok: false, code: 'download-failed', message: `群文件“${options.ref.name}”下载为空。` };
    }
    return { ok: true, bytes: downloaded.bytes, fileName: options.ref.name };
  } catch (error) {
    if (error instanceof PublicWebError && error.code === 'too-large') {
      return { ok: false, code: 'too-large', message: `群文件“${options.ref.name}”体积超过上限。` };
    }
    if (error instanceof PublicWebError && error.code === 'denied') {
      return { ok: false, code: 'host-denied', message: `群文件“${options.ref.name}”下载域名不在允许范围内。` };
    }
    if (error instanceof PublicWebError && error.code === 'timeout') {
      return { ok: false, code: 'timeout', message: `群文件“${options.ref.name}”下载超时，请稍后重试。` };
    }
    return { ok: false, code: 'download-failed', message: `群文件“${options.ref.name}”下载失败或链接已失效，请重新发送后再试。` };
  }
}
