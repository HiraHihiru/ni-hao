export type GroupScope = string & { readonly __group: unique symbol };

export function groupScope(value: string): GroupScope {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw new Error('Invalid group scope');
  return value as GroupScope;
}

export interface Evidence {
  id: string;
  title: string;
  locator: string;
  text: string;
  kind: 'local' | 'web';
  url?: string;
}

export interface Question {
  key: string;
  group: GroupScope;
  messageId: string;
  text: string;
}

export interface SourceInput {
  key: string;
  title: string;
  text: string;
  kind: 'local' | 'web';
  url?: string;
}

export type ModelResult =
  | { kind: 'answered'; text: string; evidenceIds: string[] }
  | { kind: 'need-more' }
  | { kind: 'unknown' };

export interface AnswerModel {
  answer(question: string, evidence: readonly Evidence[]): Promise<ModelResult>;
}

export type SendResult = { kind: 'confirmed'; messageId: string } | { kind: 'failed' } | { kind: 'unknown' };

export interface Transport {
  send(question: Question, text: string): Promise<SendResult>;
}

export type MessageState = 'processing' | 'sending' | 'sent' | 'uncertain' | 'failed';

export type TurnResult =
  | { kind: 'ignored' | 'duplicate' }
  | { kind: 'replied'; text: string }
  | { kind: 'failed' | 'uncertain' };

export type SupplementResult =
  | { kind: 'evidence'; evidence: Evidence[] }
  | { kind: 'denied' }
  | { kind: 'empty' }
  | { kind: 'failed' };

export interface Supplement {
  retrieve(question: string): Promise<SupplementResult>;
}
