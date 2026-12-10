import type { IncomingFileRef, IncomingImageRef, MediaPort, Question, ResolvedImage, ResolvedReplyContext } from './domain.ts';

const MAX_TURN_IMAGES = 2;

export interface TurnMediaResolution {
  readonly replyContext?: ResolvedReplyContext;
  readonly images: readonly ResolvedImage[];
  readonly replyFiles?: readonly IncomingFileRef[];
  readonly warnings?: readonly string[];
  readonly notice?: string;
  readonly fatal?: boolean;
}

export async function resolveTurnMedia(input: {
  question: Question;
  media?: MediaPort;
  supportsVision: boolean;
  signal?: AbortSignal;
}): Promise<TurnMediaResolution> {
  let replyContext: ResolvedReplyContext | undefined;
  let replyImages: readonly IncomingImageRef[] = [];
  let replyFiles: readonly IncomingFileRef[] = [];
  if (input.question.replyToId && input.media?.resolveReply) {
    try {
      const resolved = await input.media.resolveReply(input.question.replyToId, input.question.senderId, input.signal);
      replyContext = resolved.reply;
      replyImages = resolved.images;
      replyFiles = resolved.files ?? [];
    } catch {
      replyContext = undefined;
      replyImages = [];
      replyFiles = [];
    }
  }
  const combined: Array<IncomingImageRef & { source: 'current' | 'reply' }> = [
    ...(input.question.images ?? []).map(ref => ({ ...ref, source: 'current' as const })),
    ...replyImages.map(ref => ({ ...ref, source: 'reply' as const })),
  ].slice(0, MAX_TURN_IMAGES);

  const imageOnlyFailure = (warnings?: readonly string[]) => ({
    replyContext,
    images: [] as readonly ResolvedImage[],
    fatal: true,
    notice: warnings?.length
      ? `${warnings.join(' ')} 请改用文字描述或重新发送截图。`
      : '未能读取附带图片（仅支持 4 MiB 以内的 PNG/JPEG/WebP/GIF 图片），请改用文字描述或重新发送截图。',
  });
  const missingUserText = input.question.hasUserText === false;

  if (combined.length > 0 && !input.supportsVision) {
    return {
      replyContext,
      images: [],
      fatal: true,
      notice: '当前配置的模型不支持图片读取，请改用文字描述或切换支持视觉的模型。',
    };
  }
  if (combined.length > 0) {
    if (!input.media?.loadImages) {
      if (missingUserText && !replyContext?.text) return imageOnlyFailure();
      return { replyContext, images: [], warnings: ['当前未启用图片读取通道。'] };
    }
    try {
      const loaded = await input.media.loadImages(combined, input.signal);
      if (loaded.images.length === 0 && missingUserText && !replyContext?.text) {
        return imageOnlyFailure(loaded.warnings);
      }
      return {
        replyContext,
        images: loaded.images,
        ...(replyFiles.length ? { replyFiles } : {}),
        ...(loaded.warnings.length ? { warnings: loaded.warnings } : {}),
      };
    } catch {
      if (missingUserText && !replyContext?.text) return imageOnlyFailure();
      return { replyContext, images: [], ...(replyFiles.length ? { replyFiles } : {}), warnings: ['未能读取附带图片（仅支持 4 MiB 以内的 PNG/JPEG/WebP/GIF 图片）。'] };
    }
  }
  return { replyContext, images: [], ...(replyFiles.length ? { replyFiles } : {}) };
}
