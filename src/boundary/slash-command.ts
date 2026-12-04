export type SlashCommandText = string & { readonly __slashCommand: unique symbol };

export function asSlashCommand(input: string): SlashCommandText | undefined {
  const trimmed = input.trim();
  return trimmed.startsWith('/') ? (trimmed as SlashCommandText) : undefined;
}

export const COMMAND_HELP_TEXT = [
  '在群里 @ 我后，可以使用这些指令。',
  '/偏好 查看你在本群保存的偏好和编号。',
  '/偏好 新建 <内容> 保存表达偏好。',
  '/偏好 更新 <编号> <内容> 修改指定偏好。',
  '/偏好 忘记 <编号> 撤销指定偏好。',
  '/历史 查看你在本群的提问记录，也可以用 /历史 今天 查看当天记录。',
  '/历史 继续 查看下一页历史列表或继续展开当前详情。',
  '/历史 展开 <编号> 查看已显示历史记录的详情。',
  '/历史 搜索 <关键词> 查找你在本群的历史记录。',
  '/新话题 [问题] 归档当前话题并开启干净新会话。',
  '/不联网 <问题> 或 /本地 <问题> 仅使用当前群本地资料，禁止公开检索与网页读取。',
  '/帮助 或 /指令 查看可用指令。',
].join('\n');

export function parseHelpCommand(command: SlashCommandText): string | undefined {
  if (/[\r\n\u2028\u2029]/u.test(command)) return;
  // boundary-ok(explicit-command): explicit /帮助 or /指令 slash command | owner: qqbot
  if (/^\/(?:帮助|指令|help)$/iu.test(command)) return COMMAND_HELP_TEXT;
}

export interface SlashWebDirective {
  readonly publicWeb: 'forbidden';
  readonly question: string;
}

export function parseWebDirective(command: SlashCommandText): SlashWebDirective | undefined {
  // boundary-ok(explicit-command): explicit /不联网 or /本地 slash directive | owner: qqbot
  const match = command.match(/^\/(?:不联网|本地)(?:[\s，,:：]+([\s\S]*))?$/u);
  if (!match) return undefined;
  return { publicWeb: 'forbidden', question: (match[1] ?? '').trim() };
}

export interface SlashNewTopicCommand {
  readonly question: string;
}

export function parseNewTopicCommand(command: SlashCommandText): SlashNewTopicCommand | undefined {
  // boundary-ok(explicit-command): explicit /新话题 or /重置会话 slash command | owner: qqbot
  const match = command.match(/^\/(?:新话题|重置会话)(?:[\s，,:：]+([\s\S]*))?$/u);
  return match ? { question: (match[1] ?? '').trim() } : undefined;
}
