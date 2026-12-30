import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { extractSenderDisplayName } from '../boundary/display-name.ts';
import type { ForwardLoadResult, GroupFileLoadResult, GroupScope, ImageMediaType, ImageSource, IncomingFileRef, IncomingForwardRef, IncomingImageRef, MediaPort, ResolvedImage, ResolvedReplyContext } from '../agent/domain.ts';
import { PublicHttpFetcher, PublicWebError } from '../knowledge/http-fetcher.ts';
import { loadOneBotGroupFile } from './file-resolver.ts';
import { FORWARD_MAX_CHARS, FORWARD_REPLY_PREVIEW_CHARS, resolveForwardMessage } from './forward-resolver.ts';
import type { OneBotClient } from './onebot-client.ts';
import { parseMessageSegments } from './onebot.ts';

const MAX_TURN_IMAGES = 2;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 64;
const DEFAULT_MEDIA_TIMEOUT_MS = 10_000;
const TENCENT_IMAGE_HOSTS = ['qpic.cn', 'qq.com', 'qq.com.cn', 'gtimg.cn'] as const;

type ImageFailureReason = 'too-large' | 'unsupported-format' | 'host-denied' | 'download-failed';
type ImageAttempt =
  | { ok: true; data: Uint8Array; mediaType: ImageMediaType }
  | { ok: false; reason: ImageFailureReason };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function senderIdOf(value: unknown): string | undefined {
  if (typeof value === 'string' && /^-?\d{1,20}$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return undefined;
}

function detectImageMediaType(bytes: Uint8Array): ImageMediaType | undefined {
  if (bytes.byteLength >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  if (bytes.byteLength >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif';
  }
  return undefined;
}

async function readSafeLocalImage(filePath: string, signal?: AbortSignal): Promise<ImageAttempt | undefined> {
  if (signal?.aborted) return undefined;
  if (!filePath || filePath.includes('\0') || filePath.startsWith('\\\\') || filePath.startsWith('//') || !isAbsolute(filePath)) {
    return undefined;
  }
  try {
    const stat = await lstat(filePath);
    if (signal?.aborted) return undefined;
    if (!stat.isFile() || stat.size <= 0) return undefined;
    if (stat.size > MAX_IMAGE_BYTES) return { ok: false, reason: 'too-large' };
    const raw = await readFile(filePath, signal ? { signal } : undefined);
    const data = raw.byteOffset === 0 && raw.byteLength === raw.buffer.byteLength
      ? new Uint8Array(raw.buffer)
      : new Uint8Array(raw);
    if (data.byteLength <= 0) return undefined;
    if (data.byteLength > MAX_IMAGE_BYTES) return { ok: false, reason: 'too-large' };
    const mediaType = detectImageMediaType(data);
    return mediaType ? { ok: true, data, mediaType } : { ok: false, reason: 'unsupported-format' };
  } catch {
    return undefined;
  }
}

function decodeSafeBase64Image(raw: string): ImageAttempt | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const payload = trimmed.startsWith('base64://')
    ? trimmed.slice('base64://'.length)
    : trimmed.replace(/^data:image\/[a-z0-9.+-]+;base64,/iu, '');
  if (!payload) return undefined;
  if (payload.length > MAX_BASE64_CHARS) return { ok: false, reason: 'too-large' };
  const data = new Uint8Array(Buffer.from(payload, 'base64'));
  if (data.byteLength <= 0) return undefined;
  if (data.byteLength > MAX_IMAGE_BYTES) return { ok: false, reason: 'too-large' };
  const mediaType = detectImageMediaType(data);
  return mediaType ? { ok: true, data, mediaType } : { ok: false, reason: 'unsupported-format' };
}

function formatImageWarning(reason?: ImageFailureReason): string {
  switch (reason) {
    case 'too-large':
      return '无法读取一张群聊图片：文件超过 4 MiB 上限。';
    case 'unsupported-format':
      return '无法读取一张群聊图片：图片格式不受支持（仅支持 PNG/JPEG/WebP/GIF）。';
    case 'host-denied':
      return '无法读取一张群聊图片：图片下载域名不在允许范围内。';
    default:
      return '无法读取一张群聊图片：本地缓存不可用且下载失败（仅支持 4 MiB 以内的 PNG/JPEG/WebP/GIF）。';
  }
}

type MediaResolverClient = Pick<OneBotClient, 'getMsg' | 'getImage'> & Partial<Pick<OneBotClient, 'getFile' | 'getGroupFileUrl' | 'getForwardMsg'>>;

export class OneBotMediaResolver implements MediaPort {
  private readonly client: MediaResolverClient;
  private readonly fetcher: PublicHttpFetcher;
  private readonly timeoutMs: number;
  private readonly selfId?: string;

  constructor(options: {
    client: MediaResolverClient;
    fetcher?: PublicHttpFetcher;
    timeoutMs?: number;
    selfId?: string;
  }) {
    this.client = options.client;
    this.fetcher = options.fetcher ?? new PublicHttpFetcher({ timeoutMs: options.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS });
    this.timeoutMs = options.timeoutMs ?? DEFAULT_MEDIA_TIMEOUT_MS;
    this.selfId = options.selfId;
  }

  async resolveReply(
    messageId: string,
    currentSenderId: string | undefined,
    signal?: AbortSignal,
    expectedGroup?: GroupScope,
  ): Promise<{ reply?: ResolvedReplyContext; images: readonly IncomingImageRef[]; files?: readonly IncomingFileRef[]; forwards?: readonly IncomingForwardRef[] }> {
    if (signal?.aborted) return { images: [] };
    try {
      const res = await this.client.getMsg(messageId);
      if (!res.ok || !isRecord(res.data)) return { images: [] };
      if (expectedGroup && (res.data.message_type !== undefined || res.data.group_id !== undefined)) {
        const rawGroup = res.data.group_id === undefined ? undefined : String(res.data.group_id);
        if (res.data.message_type !== 'group' || rawGroup !== expectedGroup) return { images: [] };
      }
      const parsed = parseMessageSegments(res.data.message, messageId);
      const rawSender = isRecord(res.data.sender) ? senderIdOf(res.data.sender.user_id) : senderIdOf(res.data.user_id);
      const safeName = extractSenderDisplayName(res.data.sender);
      const senderAlias = this.selfId && rawSender === this.selfId
        ? '助手'
        : currentSenderId && rawSender === currentSenderId
          ? (safeName ? `${safeName}(当前提问者)` : '当前提问者')
          : (safeName ?? '被引用群友');
      let text = parsed.text.slice(0, 2000);
      const images = parsed.images.slice(0, MAX_TURN_IMAGES);
      const files = parsed.files.slice(0, 1);
      const forwards = parsed.forwards.slice(0, 1);
      if (forwards.length && !text) {
        const loaded = await this.loadForward(forwards[0]!, signal);
        if (loaded.ok) {
          const preview = loaded.text.slice(0, FORWARD_REPLY_PREVIEW_CHARS);
          const clipped = loaded.truncated || loaded.text.length > FORWARD_REPLY_PREVIEW_CHARS;
          text = clipped ? `${preview}\n[合并转发预览已截断，完整内容请用 read_forward_msg 读取]` : preview;
        } else {
          text = `[${loaded.message}]`;
        }
      }
      if (!text && !images.length && !files.length && !forwards.length) return { images: [] };
      const fallbackText = files.length ? `[文件: ${files[0]!.name}]` : forwards.length ? '[合并转发]' : `[图片x${images.length}]`;
      return {
        reply: { messageId, senderAlias, text: text || fallbackText, imageCount: images.length },
        images,
        ...(files.length ? { files } : {}),
        ...(forwards.length ? { forwards } : {}),
      };
    } catch {
      return { images: [] };
    }
  }

  async loadForward(ref: IncomingForwardRef, signal?: AbortSignal): Promise<ForwardLoadResult> {
    if (!this.client.getForwardMsg) {
      return { ok: false, code: 'unavailable', message: '当前 OneBot 连接未启用合并转发读取接口。' };
    }
    return resolveForwardMessage({
      client: { getForwardMsg: this.client.getForwardMsg.bind(this.client) },
      ref,
      signal,
      maxChars: FORWARD_MAX_CHARS,
    });
  }

  async loadGroupFile(group: GroupScope, ref: IncomingFileRef, signal?: AbortSignal): Promise<GroupFileLoadResult> {
    if (!this.client.getFile || !this.client.getGroupFileUrl) {
      return { ok: false, code: 'unavailable', message: '当前 OneBot 连接未启用群文件读取接口。' };
    }
    return loadOneBotGroupFile({
      client: { getFile: this.client.getFile.bind(this.client), getGroupFileUrl: this.client.getGroupFileUrl.bind(this.client) },
      fetcher: this.fetcher,
      group,
      ref,
      timeoutMs: Math.max(this.timeoutMs, 30_000),
      signal,
    });
  }

  async loadImages(
    refs: readonly (IncomingImageRef & { source: ImageSource })[],
    signal?: AbortSignal,
  ): Promise<{ images: readonly ResolvedImage[]; warnings: readonly string[] }> {
    const deadline = Date.now() + this.timeoutMs;
    const outcomes = await Promise.all(
      refs.slice(0, MAX_TURN_IMAGES).map(ref => this.resolveSingleImage(ref, deadline, signal)),
    );
    const images: ResolvedImage[] = [];
    const warnings: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.image) images.push(outcome.image);
      if (outcome.warning) warnings.push(outcome.warning);
    }
    return { images, warnings };
  }

  private async resolveSingleImage(
    ref: IncomingImageRef & { source: ImageSource },
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ image?: ResolvedImage; warning?: string }> {
    if (signal?.aborted || Date.now() >= deadline) return {};
    let candidateUrl = ref.url;
    let resolved: { data: Uint8Array; mediaType: ImageMediaType } | undefined;
    let failureReason: ImageFailureReason | undefined;
    if (ref.file) {
      try {
        const info = await this.client.getImage(ref.file);
        if (signal?.aborted) return {};
        if (info.ok && isRecord(info.data)) {
          if (typeof info.data.file === 'string') {
            const localAttempt = await readSafeLocalImage(info.data.file, signal);
            if (localAttempt?.ok) resolved = localAttempt;
            else if (localAttempt) failureReason = localAttempt.reason;
          }
          if (signal?.aborted) return {};
          if (!resolved && typeof info.data.base64 === 'string') {
            const b64Attempt = decodeSafeBase64Image(info.data.base64);
            if (b64Attempt?.ok) resolved = b64Attempt;
            else if (b64Attempt && !failureReason) failureReason = b64Attempt.reason;
          }
          if (!resolved && typeof info.data.url === 'string' && info.data.url.trim()) {
            candidateUrl = info.data.url.trim();
          }
        }
      } catch {
        // Fall back to candidate URL below
      }
    }
    if (!resolved && !failureReason && candidateUrl) {
      if (signal?.aborted || Date.now() >= deadline) return {};
      try {
        const downloaded = await this.fetcher.fetchBinaryByDeadline(
          candidateUrl,
          deadline,
          { maxBytes: MAX_IMAGE_BYTES, allowedHosts: TENCENT_IMAGE_HOSTS },
          signal,
        );
        if (downloaded.bytes.byteLength > 0 && downloaded.bytes.byteLength <= MAX_IMAGE_BYTES) {
          const mediaType = detectImageMediaType(downloaded.bytes);
          if (mediaType) resolved = { data: downloaded.bytes, mediaType };
          else failureReason = 'unsupported-format';
        }
      } catch (error) {
        if (error instanceof PublicWebError && error.code === 'too-large') failureReason = 'too-large';
        else if (error instanceof PublicWebError && error.code === 'denied') failureReason = 'host-denied';
        else failureReason = 'download-failed';
      }
    }
    if (resolved) {
      return {
        image: {
          mediaType: resolved.mediaType,
          data: resolved.data,
          source: ref.source,
          byteLength: resolved.data.byteLength,
        },
      };
    }
    if (signal?.aborted) return {};
    return { warning: formatImageWarning(failureReason) };
  }
}
