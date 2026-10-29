import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createChatGPT } from '@siwc/local';
import type { ChatGPTClient } from '@siwc/local';
import type { AgentAction, AgentContext, AnswerModel, Evidence, ModelResult } from './domain.ts';
import { agentInstructions, groundedMessages, parseAgentAction, parseModelResult } from './model.ts';

function protect(value: Uint8Array, decrypt = false): Buffer {
  const operation = decrypt ? 'Unprotect' : 'Protect';
  const script = `Add-Type -AssemblyName System.Security; $bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $result=[Security.Cryptography.ProtectedData]::${operation}($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: Buffer.from(value).toString('base64'), encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  if (result.status !== 0 || result.error) throw new Error('Windows credential encryption failed');
  return Buffer.from(result.stdout.trim(), 'base64');
}

function requireLocalSignIn(): never { throw new Error('Authorize ChatGPT locally before starting the bot'); }

export function chatGPTClient(openBrowser: (url: string) => void = requireLocalSignIn): ChatGPTClient {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) throw new Error('ChatGPT plan login requires Windows local credential storage');
  return createChatGPT({
    appName: 'Group Knowledge Assistant', appId: 'group-knowledge-assistant', redirectPort: 0, sendHostId: true,
    storageDir: join(process.env.LOCALAPPDATA, 'GroupKnowledgeAssistant', 'chatgpt'),
    credentialEncryption: {
      id: 'windows-dpapi-current-user-v1', isAvailable: () => true,
      encrypt: text => protect(Buffer.from(text, 'utf8')),
      decrypt: bytes => protect(bytes, true).toString('utf8'),
    },
    openBrowser,
  });
}

type PlanClient = Pick<ChatGPTClient, 'streamResponse'>;

export class ChatGPTPlanModel implements AnswerModel {
  private client: PlanClient;
  private signal?: AbortSignal;

  constructor(client: PlanClient, signal?: AbortSignal) { this.client = client; this.signal = signal; }

  async answer(question: string, evidence: readonly Evidence[], requestSignal?: AbortSignal): Promise<ModelResult> {
    const result = await this.respond(question, evidence, false, 0, undefined, requestSignal);
    if (result.kind === 'search' || result.kind === 'local-search' || result.kind === 'invalid') throw new Error('Unexpected agent action');
    return result;
  }

  async act(question: string, evidence: readonly Evidence[], step: number, context: AgentContext, requestSignal?: AbortSignal): Promise<AgentAction> {
    try { return await this.respond(question, evidence, true, step, context, requestSignal); }
    catch (error) { if (error instanceof SyntaxError) return { kind: 'invalid' }; throw error; }
  }

  private async respond(question: string, evidence: readonly Evidence[], agent: boolean, step: number, context?: AgentContext, requestSignal?: AbortSignal): Promise<AgentAction> {
    const [instructions, input] = groundedMessages(question, evidence);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000), ...(this.signal ? [this.signal] : []), ...(requestSignal ? [requestSignal] : [])]);
    signal.throwIfAborted();
    let outputSize = 0;
    const result = await this.client.streamResponse({
      model: 'gpt-6-luna', reasoningEffort: 'low', instructions: agent ? agentInstructions(step, context) : instructions.content,
      input: [{ role: 'user', content: input.content }], signal,
      onDelta(delta) {
        outputSize += Buffer.byteLength(delta, 'utf8');
        if (outputSize > 32 * 1024) { controller.abort(); throw new Error('Model response exceeds limit'); }
      },
    });
    signal.throwIfAborted();
    return agent ? parseAgentAction(result.text) : parseModelResult(result.text);
  }
}
