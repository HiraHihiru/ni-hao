const EMAIL_PATTERN = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gu;

export function extractEmails(value: string): string[] {
  return value.match(EMAIL_PATTERN) ?? [];
}

export function hasPrivateSecret(value: string): boolean {
  // boundary-ok(security-dlp): high-precision credential and secret leak detection regex | owner: qqbot
  return /\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|\b(?:tvly|sk)[-_][A-Za-z0-9_-]{8,}\b|\b(?:api[_-]?key|access[_-]?token|password|secret|credential)\s*[:=]\s*[A-Za-z0-9._~+/=-]{5,}\b|\btoken\s*[:=]\s*(?=[A-Za-z0-9._~+/=-]{8,}\b)(?:(?=[A-Za-z0-9._~+/=-]*[\d_+/.-])|[A-Za-z0-9._~+/=-]{16,})[A-Za-z0-9._~+/=-]+|\b(?:password|secret|credential|otp|pin)\s+(?:\d{4,}|(?=[A-Za-z0-9_-]{8,}\b)(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+)\b|\bbearer\s+(?=[A-Za-z0-9._~+/-]{8,}\b)(?:(?=[A-Za-z0-9._~+/-]*[\d_+/.-])|[A-Za-z0-9._~+/-]{20,})[A-Za-z0-9._~+/-]+|(?:密码|验证码|密钥|口令|令牌)\s*(?:是|为|[:：=])?\s*\d{4,}|(?:密码|验证码|密钥|口令|令牌)\s*[:：=]\s*[A-Za-z0-9._~+/=-]{6,}|(?:密码|验证码|密钥|口令|令牌)(?:\s*(?:是|为)\s*|\s+)(?=[A-Za-z0-9._~+/=-]{8,})(?:(?=[A-Za-z0-9._~+/=-]*[_+=/.-])|(?=[A-Za-z0-9._~+/=-]*\d)(?=[A-Za-z0-9._~+/=-]*[A-Za-z]))[A-Za-z0-9._~+/=-]+|(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?!\w)/iu.test(value);
}

export function hasPrivateCredential(value: string): boolean {
  return hasPrivateSecret(value) || extractEmails(value).length > 0;
}

export function hasPublicSearchSensitiveNumber(value: string): boolean {
  // boundary-ok(security-dlp): account prefix and PII numeric DLP for public search | owner: qqbot
  const hasPrefixedSensitive = /(?<![A-Za-z])(?:qq|wxid|账号|卡号|身份证)\s*(?:[:：=#]\s*\d{4,}|\d{5,})(?!\d)|(?<![A-Za-z])工号\s*[:：=#]?\s*(?!(?:19|20)\d{2}(?!\d))\d{4,}(?!\d)|(?<![A-Za-z])(?:手机|电话)(?:号|号码)?\s*(?:[:：=#]\s*\d{7,}|1[3-9]\d{9}|\d{7,})(?!\d)|\buid\s*[:：=#]?\s*\d{5,}(?!\d)/iu.test(value);
  if (hasPrefixedSensitive) return true;
  const stripped = value
    .replace(/\bCVE-\d{4}-\d{4,7}\b/giu, " ")
    .replace(/\b(?:978|979)\d{10}\b/gu, " ")
    .replace(/(?<!\d)(?:400|800)\d{7}(?!\d)/gu, " ");
  for (const token of stripped.match(/(?<!\d)\d{8,}(?!\d)/gu) ?? []) {
    if (!/^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/u.test(token)) return true;
  }
  return false;
}

export function extractSensitiveQuestionLiterals(question: string): { credentials: string[]; numbers: string[] } {
  const credentials = new Set<string>();
  for (const email of extractEmails(question)) credentials.add(email);
  const secretTokenRe = /\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|\b(?:tvly|sk)[-_][A-Za-z0-9_-]{8,}\b|(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?!\w)/giu;
  for (const m of question.match(secretTokenRe) ?? []) credentials.add(m);
  // boundary-ok(security-dlp): extract exact secret values following explicit password/token labels in question | owner: qqbot
  const labeledSecretRe = /(?:\b(?:api[_-]?key|access[_-]?token|password|secret|credential)\s*[:=]\s*|\b(?:password|secret|credential|otp|pin)\s+(?=\d{4,}\b|(?=[A-Za-z0-9_-]{8,}\b)(?=[A-Za-z0-9_-]*\d))|\bbearer\s+(?=(?=[A-Za-z0-9._~+/-]{8,}\b)(?:(?=[A-Za-z0-9._~+/-]*[\d_+/.-])|[A-Za-z0-9._~+/-]{20,}))|(?:密码|验证码|密钥|口令|令牌)\s*(?:是|为|[:：=])?\s*)([A-Za-z0-9._~+/=-]{4,})/giu;
  for (const m of question.matchAll(labeledSecretRe)) {
    const val = m[1];
    if (val && val.toLowerCase() !== "token") credentials.add(val);
  }

  const numbers = new Set<string>();
  // boundary-ok(security-dlp): extract exact account/phone/uid numeric literals from question | owner: qqbot
  const prefixedNumRe = /(?<![A-Za-z])(?:qq|wxid|账号|卡号|身份证|工号|手机|电话|uid)(?:号|号码)?\s*[:：=#]?\s*(\d{4,})(?!\d)/giu;
  for (const m of question.matchAll(prefixedNumRe)) {
    const num = m[1];
    if (num && hasPublicSearchSensitiveNumber(m[0])) numbers.add(num);
  }
  const stripped = question
    .replace(/\bCVE-\d{4}-\d{4,7}\b/giu, " ")
    .replace(/\b(?:978|979)\d{10}\b/gu, " ")
    .replace(/(?<!\d)(?:400|800)\d{7}(?!\d)/gu, " ");
  for (const num of stripped.match(/(?<!\d)\d{8,}(?!\d)/gu) ?? []) {
    if (!/^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/u.test(num)) numbers.add(num);
  }
  return { credentials: [...credentials], numbers: [...numbers] };
}
