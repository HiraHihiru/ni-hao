import type { ReplyFormat } from './domain.ts';

// boundary-ok(format-syntax): markdown fenced code and quote protector | owner: qqbot
const literals = new RegExp([
  /^ {0,3}(?<fence>(?<fenceMark>`|~)\k<fenceMark>{2,})[^\r\n]*(?:\r?\n|(?![\s\S]))[\s\S]*?(?:^ {0,3}\k<fence>\k<fenceMark>*[ \t]*(?=\r?$)|(?![\s\S]))/u,
  /^ {0,3}>[^\r\n]*/u,
  /^(?: {4}|\t)[^\r\n]*/u,
  /(?<!`)(?<ticks>`+)(?!`)[^\r\n]*?(?<!`)\k<ticks>(?!`)/u,
  /“[^”\r\n]*”|「[^」\r\n]*」|『[^』\r\n]*』|‘[^’\r\n]*’/u,
  /"(?:\\.|[^"\\\r\n])*"|(?<![A-Za-z0-9])'(?:\\.|[^'\\\r\n])*'(?![A-Za-z0-9])/u,
  /https?:\/\/[^\s<>"']+|\\(?:\*{1,3}|_{1,3}|#{1,6})/iu,
].map(pattern => pattern.source).join('|'), 'gimu');
const heading = /^ {0,3}#{1,6}[ \t]+(\S[^\r\n]*?)(?:[ \t]+#+)?[ \t]*(?=\r?$)/gmu;
const asteriskStrong = /(?:(?<![A-Za-z0-9\\/*])|(?<=[A-Za-z0-9])(?=\*{2,3}[^\x00-\x7f]))(\*{2,3})(?![\s/*])([^\r\n]*?\S)\1(?!\*|:[\\/])/gu;
const underscoreStrong = /(?<![\\\p{L}\p{N}_])(_{2,3})(?![\s_])(?![A-Za-z0-9_]+\1)([^\r\n]*?\S)\1(?![\p{L}\p{N}_]|:[\\/])/gu;

export function formatReplyText(text: string, format: ReplyFormat = 'plain'): string {
  if (format === 'raw') return text;
  let separator = '\0';
  while (text.includes(separator)) separator += '\u0001';
  const protectedText: string[] = [];
  const prose = text.replace(literals, literal => {
    const index = protectedText.push(literal) - 1;
    return `${separator}${index}${separator}`;
  });
  const unescaped = !prose.includes('\n') && prose.includes('\\n\\n')
    ? prose.replace(/\\n/gu, '\n')
    : prose;
  const plain = unescaped.replace(heading, '$1').replace(asteriskStrong, '$2').replace(underscoreStrong, '$2');
  return plain.split(separator).map((part, index) => index % 2 ? protectedText[Number(part)]! : part).join('');
}
