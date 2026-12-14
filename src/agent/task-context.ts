import { asSlashCommand, COMMAND_HELP_TEXT, parseHelpCommand, parseIncompleteSlashCommand, parseNewTopicCommand, parseWebDirective, type SlashCommandText } from '../boundary/slash-command.ts';
import { createHash } from 'node:crypto';
import type { KnowledgeStore } from '../knowledge/store.ts';
import { conversationKey, resolveConversation, type ConversationState } from '../memory/conversation.ts';
import { canonicalWebUrl, mergeRecentEvidence, type EvidenceIndexEntry } from '../memory/evidence-index.ts';
import type { UrlReadSnapshot } from '../knowledge/url-coverage.ts';
import { SEARCH_EXCERPT_LOCATOR, type ConversationReply, type Evidence, type PublicModelInfo, type Question } from './domain.ts';
import { memoryScope, parseMemoryCommand, renderMemoryResult, type MemoryScope, type Preference } from '../memory/memory.ts';
import { routeHistory } from '../memory/history-browser.ts';
import { captureRetrieve } from '../ops/turn-capture.ts';
import { hasSafeConversationDiscussionText } from './answer-evidence.ts';

export function publicCapabilities(webAvailable: boolean, visionSupported = true): string[] {
  return ['当前群资料检索', '本人在当前群的历史对话检索', '受限的近期群聊上下文理解', visionSupported ? '引用消息与群截图识图' : '引用消息理解', '本人在当前群的显式偏好', '公开 HTTPS 网页正文读取', ...(webAvailable ? ['公开网页搜索'] : []), '用户提供文本的改写与总结', '创作'];
}

export function renderCapabilities(webAvailable: boolean, visionSupported = true): string {
  const visionNote = visionSupported ? '' : '\n当前配置的模型不支持图片/截图读取。';
  return `我可以提供：${publicCapabilities(webAvailable, visionSupported).join('、')}。${visionNote}\n${COMMAND_HELP_TEXT}\n未提供交互式站内搜索、登录或表单操作。`;
}

export function renderPublicInfo(info: PublicModelInfo & { capabilities?: readonly string[] }): string {
  return `当前配置的模型提供方：${info.provider}\n当前配置的模型名称：${info.configuredModel}${info.capabilities ? `\n可用能力：${info.capabilities.join('、')}。\n未提供交互式站内搜索、登录或表单操作。` : ''}`;
}

export function renderPreferences(preferences: readonly Preference[]): string {
  return preferences.length ? `你在当前群为本人保存的显式偏好：\n${preferences.map(item => `- ${item.text}`).join('\n')}` : '你在当前群尚未为本人保存显式偏好。';
}

export function conversationReplies(key: string, conversation: ConversationState): ConversationReply[] {
  return conversation.history.flatMap((item, index) => item.role !== 'assistant' ? [] : [{
    id: `reply-${createHash('sha256').update(JSON.stringify([key, index, item.text])).digest('hex').slice(0, 32)}`,
    text: item.text,
    ...(item.taint === 'private' ? { taint: 'private' as const } : {}),
  }]);
}

const normalizeQuote = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();

export function canDiscussReply(quote: string, reply: ConversationReply | undefined, text?: string): boolean {
  const normalizedQuote = normalizeQuote(quote);
  if (!reply || !normalizedQuote || !normalizeQuote(reply.text).includes(normalizedQuote)) return false;
  return text === undefined || hasSafeConversationDiscussionText(text, reply.text);
}

export function buildNextRecentEvidence(input: {
  previous?: readonly EvidenceIndexEntry[];
  evidence: readonly Evidence[];
  usedEvidenceIds: readonly string[];
  urlSnapshots: readonly UrlReadSnapshot[];
  turnTainted: boolean;
  publicWebForbidden: boolean;
  now: number;
}): EvidenceIndexEntry[] {
  const taint = input.turnTainted || input.publicWebForbidden ? ('private' as const) : undefined;
  const additions: EvidenceIndexEntry[] = [];
  for (const snapshot of input.urlSnapshots) {
    const url = canonicalWebUrl(snapshot.url);
    if (!url) continue;
    additions.push({
      kind: 'web',
      title: snapshot.title.slice(0, 160),
      url,
      readOffsets: snapshot.offsets.slice(0, 8),
      ...(snapshot.nextOffset !== undefined ? { nextOffset: snapshot.nextOffset } : {}),
      ...(snapshot.textLength !== undefined ? { textLength: snapshot.textLength } : {}),
      ...(taint ? { taint } : {}),
      recordedAt: input.now,
    });
  }
  const used = new Set(input.usedEvidenceIds);
  for (const item of input.evidence) {
    if (!used.has(item.id)) continue;
    if (item.kind === 'local') {
      additions.push({
        kind: 'local',
        title: item.title.slice(0, 160),
        ...(item.locator ? { locator: item.locator.slice(0, 160) } : {}),
        taint: 'private',
        recordedAt: input.now,
      });
    } else if (item.kind === 'web' && item.locator !== SEARCH_EXCERPT_LOCATOR) {
      const url = canonicalWebUrl(item.url);
      if (!url) continue;
      additions.push({
        kind: 'web',
        title: item.title.slice(0, 160),
        url,
        ...(item.locator ? { locator: item.locator.slice(0, 160) } : {}),
        ...(taint ? { taint } : {}),
        recordedAt: input.now,
      });
    }
  }
  return mergeRecentEvidence(input.previous, additions);
}

function handleNewTopicIngress(
  store: KnowledgeStore,
  sessionKey: string | undefined,
  scope: MemoryScope | undefined,
  slashCommand: SlashCommandText | undefined,
  memoryNow: number,
): { handled: boolean; text?: string; activeText?: string; activeSlash?: SlashCommandText } {
  const parsed = slashCommand ? parseNewTopicCommand(slashCommand) : undefined;
  if (!parsed) return { handled: false };
  const archived = sessionKey && scope ? store.archiveAndResetConversation(sessionKey, scope, 'manual-reset', memoryNow) : false;
  if (!parsed.question) {
    return {
      handled: true,
      text: archived ? '已归档当前话题并开启新会话；历史记录仍保留，可随时通过 /历史 或提问回忆。' : '当前没有进行中的话题，可直接开始新提问。',
    };
  }
  return { handled: false, activeText: parsed.question, activeSlash: asSlashCommand(parsed.question) };
}

export function resolveCommandIngress(store: KnowledgeStore, selfId: string, question: Question, scope: ReturnType<typeof memoryScope>, memoryNow: number) {
  const slashCommand = asSlashCommand(question.text);
  const command = slashCommand ? parseMemoryCommand(slashCommand) : undefined;
  const previousOperation = scope ? store.memory.operation(scope, question.key) : undefined;
  const staleRequest = scope ? store.memory.isStale(scope, question.key) : false;
  let commandHandled = Boolean(previousOperation || command || staleRequest);
  let commandFailed = false;
  let commandText: string | undefined;
  try {
    if (scope && (previousOperation || command)) commandText = renderMemoryResult(previousOperation ?? store.memory.execute(scope, question.key, command!, memoryNow), store.memory.preferences(scope));
    else if (staleRequest) commandText = '这条旧请求早于最近一次记忆变更，请重新提问。';
    else if (command) commandText = '缺少提问者身份，不能管理个人记忆。';
  } catch { commandText = '记忆操作失败，请稍后重试。'; commandHandled = true; commandFailed = true; }
  const memoryRevision = scope ? store.memory.revision(scope) : 0;
  const preferences = scope ? store.memory.preferences(scope) : [];
  const sessionKey = conversationKey(selfId, question);
  const newTopic = !commandHandled ? handleNewTopicIngress(store, sessionKey, scope, slashCommand, memoryNow) : { handled: false };
  if (newTopic.handled) { commandHandled = true; commandText = newTopic.text; }
  const activeText = newTopic.activeText ?? question.text;
  const activeSlash = newTopic.activeText !== undefined ? newTopic.activeSlash : slashCommand;
  const chainedMemoryCommand = !commandHandled && newTopic.activeText !== undefined && activeSlash ? parseMemoryCommand(activeSlash) : undefined;
  if (chainedMemoryCommand) {
    commandHandled = true;
    if (scope) commandText = renderMemoryResult(store.memory.execute(scope, question.key, chainedMemoryCommand, memoryNow), store.memory.preferences(scope));
    else commandText = '缺少提问者身份，不能管理个人记忆。';
  }
  const conversation = sessionKey ? store.readConversation(sessionKey, memoryNow) : { history: [] };
  const historyReply = scope && !commandHandled && activeSlash ? routeHistory(activeSlash, conversation.browser, {
    list: options => captureRetrieve({ target: 'history-list', scope, options }, () => store.memory.listHistory(scope, options, memoryNow)),
    read: options => captureRetrieve({ target: 'history-read', scope, options }, () => store.memory.readHistory(scope, options, memoryNow)),
    search: query => captureRetrieve({ target: 'history', scope, query }, () => store.memory.search(scope, query, {}, memoryNow)),
  }, store.memory.historyRevision(scope), question.key, memoryNow) : undefined;
  if (historyReply) { commandHandled = true; commandText = historyReply.text; }
  const helpReply = !commandHandled && activeSlash ? parseHelpCommand(activeSlash) : undefined;
  if (helpReply) { commandHandled = true; commandText = helpReply; }
  const webDirective = !commandHandled && activeSlash ? parseWebDirective(activeSlash) : undefined;
  if (webDirective && !webDirective.question) { commandHandled = true; commandText = '请在 /不联网 或 /本地 后输入具体问题。'; }
  const incompleteSlashReply = !commandHandled && activeSlash && !webDirective ? parseIncompleteSlashCommand(activeSlash) : undefined;
  if (incompleteSlashReply) { commandHandled = true; commandText = incompleteSlashReply; }
  const ephemeralCommand = Boolean(historyReply || helpReply || incompleteSlashReply);
  const effectiveText = webDirective?.question ? webDirective.question : activeText;
  const resolvedConversation = resolveConversation(effectiveText, conversation);
  if (!commandHandled && resolvedConversation.overflow) { commandHandled = true; commandText = '澄清内容已超过短会话容量，请重新完整说明问题和已选条件。'; }
  return { commandHandled, commandFailed, commandText, memoryRevision, preferences, conversation, historyReply, ephemeralCommand, webDirective, effectiveText, resolvedConversation };
}
