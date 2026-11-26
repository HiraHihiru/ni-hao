import { readFileSync, statSync } from 'node:fs';
import type { AcceptanceCaseV1, AcceptanceReportV1, AnswerModel } from '../agent/domain.ts';
import { groupScope } from '../agent/domain.ts';
import { KnowledgeStore } from '../knowledge/store.ts';
import { hasValidAnswerEvidence } from '../agent/answer-evidence.ts';
import { SEARCH_BUDGET } from '../knowledge/search-budget.ts';
import { ModelFailureError, sanitizeFailure } from './model-failure.ts';

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }

function parseCase(filename: string): AcceptanceCaseV1 {
  if (statSync(filename).size > 16 * 1024) throw new Error('Acceptance case exceeds limit');
  let value: unknown;
  try { value = JSON.parse(readFileSync(filename, 'utf8')); }
  catch { throw new Error('Invalid acceptance case'); }
  if (!isRecord(value)) throw new Error('Invalid acceptance case');
  const item = value;
  if (item.schemaVersion !== 1 || typeof item.question !== 'string' || !item.question.trim() || item.question.length > 2000 || !Array.isArray(item.requiredAnswerTerms) || item.requiredAnswerTerms.length < 1 || item.requiredAnswerTerms.length > 20 || !item.requiredAnswerTerms.every(term => typeof term === 'string' && !!term.trim() && term.length <= 100) || typeof item.expectedSourceUrl !== 'string' || item.expectedSourceUrl.length > 2048) throw new Error('Invalid acceptance case');
  const url = new URL(item.expectedSourceUrl);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid acceptance case');
  const requiredAnswerTerms = item.requiredAnswerTerms.filter((term): term is string => typeof term === 'string');
  return { schemaVersion: 1, question: item.question, requiredAnswerTerms, expectedSourceUrl: url.href };
}

export async function modelAcceptance(database: string, scope: string, filename: string, model: AnswerModel): Promise<AcceptanceReportV1> {
  const input = parseCase(filename);
  const store = new KnowledgeStore(database, { readonly: true });
  try {
    const evidence = store.retrieve(groupScope(scope), input.question, 4);
    let answer;
    try { answer = await model.answer(input.question, evidence); }
    catch (error) {
      return { schemaVersion: 1, status: 'failed', checks: { answerTerms: false, citations: false, expectedSource: false }, evidenceIds: [],
        failure: error instanceof ModelFailureError ? sanitizeFailure(error.failure) ?? { kind: 'internal', code: 'unexpected' } : { kind: 'internal', code: 'unexpected' } };
    }
    const citationsValid = answer.kind === 'answered' && hasValidAnswerEvidence(answer.text, answer.evidenceIds, evidence);
    const cited = answer.kind === 'answered' ? answer.evidenceIds.map(id => evidence.find(item => item.id === id)) : [];
    const expectedSource = cited.some(item => item?.url === input.expectedSourceUrl);
    const answerTerms = answer.kind === 'answered' && input.requiredAnswerTerms.every(term => answer.text.normalize('NFKC').toLowerCase().includes(term.normalize('NFKC').toLowerCase()));
    const report: AcceptanceReportV1 = { schemaVersion: 1, status: answerTerms && citationsValid && expectedSource ? 'passed' : 'failed', checks: { answerTerms, citations: citationsValid, expectedSource }, evidenceIds: answer.kind === 'answered' && citationsValid ? answer.evidenceIds.slice(0, SEARCH_BUDGET.evidenceCount) : [] };
    return report;
  } finally { store.close(); }
}
