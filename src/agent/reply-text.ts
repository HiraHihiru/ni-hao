const verbatimRequest = /逐字|原样|字面量|原文(?:照录|引用|是什么|怎么说)|(?:引用|摘录|贴出|给出|提供|查看)(?:这(?:段|篇)|其)?原文|\b(?:verbatim|literal)\b/iu;
const markdownRequest = /(?:用|使用|以|按|按照|输出|返回|保留|展示|生成|提供|改成|写成|给我)\s*Markdown|Markdown\s*(?:源码|源代码|原文|格式(?:输出|回复))|\b(?:in|as|raw)\s+Markdown\b/iu;
const plainTextRequest = /(?:不要|不用|无需|禁止|别)(?:用|使用|输出|返回)?\s*Markdown|\b(?:no|without)\s+Markdown\b/iu;

// boundary-ok(format-syntax): markdown fenced code and quote protector | owner: qqbot
const literals = new RegExp([
  /^ {0,3}(?<fence>(?<fenceMark>`|~)\k<fenceMark>{2,})[^\r\n]*(?:\r?\n|(?![\s\S]))[\s\S]*?(?:^ {0,3}\k<fence>\k<fenceMark>*[ \t]*(?=\r?$)|(?![\s\S]))/u,
  /^ {0,3}>[^\r\n]*/u,
  /^(?: {4}|\t)[^\r\n]*/u,
  /(?<!`)(?<ticks>`+)(?!`)[^\r\n]*?(?<!`)\k<ticks>(?!`)/u,
  /“[^”\r\n]*”|「[^」\r\n]*」|『[^』\r\n]*』|‘[^’\r\n]*’/u,
  /"(?:\\.|[^"\\\r\n])*"|(?<![\p{L}\p{N}])'(?:\\.|[^'\\\r\n])*'(?![\p{L}\p{N}])/u,
  /https?:\/\/[^\s<>"']+|\\(?:\*{1,3}|_{1,3}|#{1,6})/iu,
].map(pattern => pattern.source).join('|'), 'gimu');
const heading = /^ {0,3}#{1,6}[ \t]+(\S[^\r\n]*?)(?:[ \t]+#+)?[ \t]*(?=\r?$)/gmu;
const asteriskStrong = /(?:(?<![A-Za-z0-9\\/*])|(?<=[A-Za-z0-9])(?=\*{2,3}[^\x00-\x7f]))(\*{2,3})(?![\s/*])([^\r\n]*?\S)\1(?!\*|:[\\/])/gu;
const underscoreStrong = /(?<![\\\p{L}\p{N}_])(_{2,3})(?![\s_])([^\r\n]*?\S)\1(?![\p{L}\p{N}_]|:[\\/])/gu;

export function formatReplyText(text: string, question: string): string {
  if (verbatimRequest.test(question) || (markdownRequest.test(question) && !plainTextRequest.test(question))) return text;
  let separator = '\0';
  while (text.includes(separator)) separator += '\u0001';
  const protectedText: string[] = [];
  const prose = text.replace(literals, literal => {
    const index = protectedText.push(literal) - 1;
    return `${separator}${index}${separator}`;
  });
  const plain = prose.replace(heading, '$1').replace(asteriskStrong, '$2').replace(underscoreStrong, '$2');
  return plain.split(separator).map((part, index) => index % 2 ? protectedText[Number(part)]! : part).join('');
}
