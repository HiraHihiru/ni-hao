import {
  extractSensitiveQuestionLiterals,
  hasPrivateCredential,
  hasPublicSearchSensitiveNumber,
} from "../boundary/dlp.ts";
import { PublicWebError } from "./http-fetcher.ts";

const queryValues = new WeakMap<SafePublicQuery, string>();
const queryGuard = Symbol("SafePublicQuery");

function isPrivateAsciiIdentifier(token: string): boolean {
  return /_/u.test(token);
}

function leaksPrivateContext(
  query: string,
  normalizedQuestionText: string,
  publicContext: readonly string[] | undefined,
  privateContext: readonly string[],
): boolean {
  const publicAllowLower = [normalizedQuestionText, ...(publicContext ?? [])].join("\n").toLocaleLowerCase();
  const privateJoined = privateContext.join("\n").toLocaleLowerCase();
  const privateOnlyAscii = new Set<string>();
  for (const token of privateJoined.match(/[a-z0-9][a-z0-9_-]{2,}/giu) ?? []) {
    if (isPrivateAsciiIdentifier(token) && !publicAllowLower.includes(token)) privateOnlyAscii.add(token);
  }
  const queryAscii = query.toLocaleLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/giu) ?? [];
  if (queryAscii.some(token => privateOnlyAscii.has(token))) return true;
  let fourCharMatches = 0;
  for (const han of query.match(/\p{Script=Han}{4,}/gu) ?? []) {
    if (han.length >= 6) {
      for (let i = 0; i <= han.length - 6; i++) {
        const hex = han.slice(i, i + 6);
        if (!publicAllowLower.includes(hex) && privateJoined.includes(hex)) return true;
      }
    }
    for (let i = 0; i <= han.length - 4;) {
      const quad = han.slice(i, i + 4);
      if (!publicAllowLower.includes(quad) && privateJoined.includes(quad)) {
        fourCharMatches++;
        if (fourCharMatches >= 2) return true;
        i += 4;
      } else {
        i++;
      }
    }
  }
  return false;
}

function boundQuestionPrefix(value: string, max = 160): string {
  if (value.length <= max) return value;
  const slice = value.slice(0, max);
  const half = Math.floor(max / 2);
  let cut = -1;
  for (let i = slice.length - 1; i >= half; i--) {
    if (/[\s，。！？；：、,.;!?]/u.test(slice[i]!)) {
      cut = i;
      break;
    }
  }
  if (cut >= half) return slice.slice(0, cut).trim();
  if (/[A-Za-z0-9]/u.test(value[max] ?? "") && /[A-Za-z0-9]$/u.test(slice)) {
    const trimmed = slice.replace(/[A-Za-z0-9]+$/u, "").trim();
    if (trimmed.length >= half) return trimmed;
  }
  return slice.trim();
}

export type PublicQueryDenyReason = "empty" | "credential" | "long-number" | "url-or-path" | "private-context";
export type SafePublicQueryPlan =
  | Readonly<{ ok: true; query: SafePublicQuery }>
  | Readonly<{ ok: false; reason: PublicQueryDenyReason }>;

function queryEchoesLiteral(queryLower: string, literal: string): boolean {
  const lower = literal.toLowerCase();
  const isBoundaryChar = (ch: string | undefined, digitsOnly: boolean) =>
    ch === undefined || (digitsOnly ? !/\d/u.test(ch) : !/[a-z0-9_-]/u.test(ch));
  const digitsOnly = /^\d+$/u.test(lower);
  let pos = queryLower.indexOf(lower);
  while (pos !== -1) {
    const before = pos > 0 ? queryLower[pos - 1] : undefined;
    const after = queryLower[pos + lower.length];
    if (isBoundaryChar(before, digitsOnly) && isBoundaryChar(after, digitsOnly)) return true;
    pos = queryLower.indexOf(lower, pos + 1);
  }
  return false;
}

function isSafeQuery(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 160 &&
    !hasPrivateCredential(value) &&
    !/https?:\/\/|[A-Za-z]:[\\/]|\\\\/iu.test(value) &&
    !hasPublicSearchSensitiveNumber(value)
  );
}

export class SafePublicQuery {
  value(): string {
    return queryValues.get(this)!;
  }

  private constructor(value: string, guard: symbol) {
    if (guard !== queryGuard || !isSafeQuery(value)) {
      throw new PublicWebError("denied", "SafePublicQuery must be created by the public query planner");
    }
    queryValues.set(this, value);
    Object.freeze(this);
  }

  static planProposal(
    question: string,
    proposal: string,
    publicContext?: readonly string[],
    privateContext?: readonly string[],
    sensitiveSources?: readonly string[],
  ): SafePublicQueryPlan {
    if (typeof question !== "string" || typeof proposal !== "string") return { ok: false, reason: "empty" };
    const query = proposal.replace(/\s+/gu, " ").trim();
    if (!/[\p{L}\p{N}]/u.test(query)) return { ok: false, reason: "empty" };
    if (hasPrivateCredential(query)) return { ok: false, reason: "credential" };
    if (/https?:\/\/|[A-Za-z]:[\\/]|\\\\/iu.test(query)) return { ok: false, reason: "url-or-path" };
    if (hasPublicSearchSensitiveNumber(query)) return { ok: false, reason: "long-number" };
    const queryLower = query.toLowerCase();
    for (const sourceText of [question, ...(sensitiveSources ?? [])]) {
      const sensitive = extractSensitiveQuestionLiterals(sourceText);
      if (sensitive.credentials.some(lit => queryEchoesLiteral(queryLower, lit))) return { ok: false, reason: "credential" };
      if (sensitive.numbers.some(lit => queryEchoesLiteral(queryLower, lit))) return { ok: false, reason: "long-number" };
    }
    const normalizedQuestionText = question.replace(/\s+/gu, " ").trim();
    if (privateContext?.length && leaksPrivateContext(query, normalizedQuestionText, publicContext, privateContext)) {
      return { ok: false, reason: "private-context" };
    }
    const bounded = isSafeQuery(query) ? query : boundQuestionPrefix(query);
    return bounded && isSafeQuery(bounded)
      ? { ok: true, query: new SafePublicQuery(bounded, queryGuard) }
      : { ok: false, reason: "empty" };
  }

  static fromProposal(
    question: string,
    proposal: string,
    publicContext?: readonly string[],
    privateContext?: readonly string[],
    sensitiveSources?: readonly string[],
  ): SafePublicQuery | undefined {
    const plan = SafePublicQuery.planProposal(question, proposal, publicContext, privateContext, sensitiveSources);
    return plan.ok ? plan.query : undefined;
  }
}
