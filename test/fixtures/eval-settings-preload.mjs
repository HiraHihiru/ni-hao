import { writeFileSync } from 'node:fs';
import { nativeResponse } from './openai-native-response.ts';
import { openaiResponse } from './openai-response.ts';

const requests = [];
globalThis.fetch = async (url, init) => {
  if (new URL(String(url)).origin !== new URL(process.env.OPENAI_BASE_URL).origin || requests.length >= 3) throw new Error('SYNTHETIC_REQUEST_BOUNDARY');
  const body = JSON.parse(String(init.body));
  const native = process.env.QQBOT_MODEL_TOOL_MODE === 'native';
  const resolver = body.max_output_tokens === 500;
  requests.push(body);
  writeFileSync(process.env.EVAL_METADATA_WIRE_OUT, JSON.stringify(requests));
  if (resolver) {
    const ready = { needsClarification: false, task: 'current', question: '', options: [] };
    return native ? nativeResponse([{ id: 'resolution', name: 'resolve_task', input: ready }]) : openaiResponse(ready, 'completed', undefined, false);
  }
  const blocks = body.input.filter(item => item.role === 'user').flatMap(item => item.content.map(part => JSON.parse(part.text)));
  const control = blocks.filter(item => item.kind === 'control').at(-1);
  const action = control.evidenceIds.length
    ? { kind: 'answered', text: '白鹭专业版支持12个并发任务。', evidenceIds: control.evidenceIds }
    : { kind: 'local-search', query: '白鹭' };
  return native
    ? nativeResponse([{ id: `main-${requests.length}`, name: action.kind === 'answered' ? 'finish' : 'local_search', input: action.kind === 'answered' ? action : { query: action.query } }])
    : openaiResponse(action);
};
