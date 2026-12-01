import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasValidAnswerEvidence, hasValidReferences } from '../src/agent/answer-evidence.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';

const group = groupScope('101');
const msgEvent = (text = '引用资料说明什么？', messageId = 1) => ({
  post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: messageId,
  message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
});

function fixture(model: AnswerModel) {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, { key: 'guide', title: '引用资料', text: '引用必须使用实际来源。测试项目备份保留19天。', kind: 'local' });
  const sent: string[] = [];
  const app = new Assistant({
    store, model, selfId: '42', groups: new Set([group]),
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } },
  });
  return { store, app, sent };
}

function actFixture(decide: (evidence: readonly Evidence[], context: AgentContext) => AgentAction) {
  const contexts: AgentContext[] = [];
  const f = fixture({
    async answer() { throw new Error('Agent only'); },
    async act(_q, evidence, _step, context) { contexts.push(context); return decide(evidence, context); },
  });
  return { ...f, contexts };
}

test('shared citation validation rejects provider syntax, scoped handles, and unacquired URLs or paths', () => {
  const ids = ['source'];
  for (const text of ['说明citesource', '说明cite', '说明source', '说明', '说明 0123456789abcdef/web:source', '说明 0123456789ABCDEF/source']) {
    assert.equal(hasValidReferences(text, ids, ids), false, text);
    assert.equal(hasValidAnswerEvidence(text, ids, [{ id: 'source', title: 'Title', locator: 'Body', text: 'Body', kind: 'local' }]), false, text);
  }
  assert.equal(hasValidReferences('cite 是一个普通英文单词。普通私用符号\uE300仍可出现。', ids, ids), true);
  assert.equal(hasValidReferences('普通回答。', ['missing'], ids), false);
  assert.equal(hasValidReferences('普通回答。', [], ids), false);

  const cited: Evidence = { id: 'web:72', title: 'Issue #72', locator: '公开网页', text: '入口：https://invite.linuxdo.org/ 。', kind: 'web', url: 'https://github.com/linux-do/override/issues/72' };
  const uncited: Evidence = { id: 'web:other', title: '其他页面', locator: '公开网页', text: '另有入口 https://other.example/hidden', kind: 'web', url: 'https://other.example/page' };
  assert.equal(hasValidAnswerEvidence('入口：https://invite.linuxdo.org/ 。', ['web:72'], [cited, uncited]), true);
  assert.equal(hasValidAnswerEvidence('已读取 https://github.com/linux-do/override/issues/72 正文。', ['web:72'], [cited, uncited]), true);
  for (const bad of ['https://ungrounded.example/fake', 'https://other.example/hidden', 'file:///etc/passwd', 'C:\\private\\note.txt', '\\\\server\\guide']) {
    assert.equal(hasValidAnswerEvidence(`详见 ${bad} 。`, ['web:72'], [cited, uncited]), false, bad);
  }
});

for (const corrected of [true, false]) {
  test(`cited agent reply ${corrected ? 'repairs' : 'blocks'} provider syntax within one correction`, async () => {
    let calls = 0;
    const f = actFixture((evidence, context) => {
      calls++;
      if (calls === 1) return { kind: 'local-search', query: '引用' };
      if (calls === 3) assert.equal(context.feedback?.code, 'invalid-citation');
      return { kind: 'answered', text: calls === 3 && corrected ? '引用必须使用实际来源。' : '引用必须使用实际来源。cite0123456789abcdef/source', evidenceIds: evidence.map(i => i.id) };
    });
    try {
      await f.app.handle(msgEvent());
      assert.equal(calls, 3);
      assert.equal(f.sent.length, 1);
      assert.doesNotMatch(f.sent[0]!, /[\uE200-\uE202]|0123456789abcdef/u);
      assert.match(f.sent[0]!, corrected ? /实际来源[\s\S]*来源\n\[1\] 引用资料/u : /无法核实/u);
      assert.equal(f.store.memory.snapshot({ selfId: '42', group, senderId: '7' }).timeline?.at(-1)?.state, corrected ? 'confirmed-answer' : 'confirmed-notice');
    } finally { f.store.close(); }
  });
}

test('answer-only path cannot publish provider citation metadata', async () => {
  const f = fixture({ async answer(_q, evidence) { return { kind: 'answered', text: '引用必须使用实际来源。cite0123456789abcdef/source', evidenceIds: evidence.map(i => i.id) }; } });
  try {
    await f.app.handle(msgEvent());
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0]!, /无法核实/u);
    assert.doesNotMatch(f.sent[0]!, /[\uE200-\uE202]|0123456789abcdef/u);
  } finally { f.store.close(); }
});

test('history recall shares provider syntax rejection and can repair', async () => {
  let calls = 0;
  const f = actFixture((_e, context) => {
    calls++;
    if (calls === 1) return { kind: 'history-search', query: '引用' };
    if (calls === 3) assert.equal(context.feedback?.code, 'invalid-citation');
    return { kind: 'recalled', text: calls === 2 ? '此前说过引用。cite0123456789abcdef/history' : '此前说过引用。', historyIds: context.recalled!.map(h => h.id) };
  });
  try {
    const prev = { key: '42:101:old', group, senderId: '7', messageId: 'old', text: '引用怎么做' };
    f.store.claim(prev); f.store.transition(prev.key, 'processing', 'sending');
    f.store.confirmSent(prev, '42', undefined, Date.now(), { text: '引用必须对应实际资料。', messageId: 'old-reply', evidenceIds: [] });
    await f.app.handle(msgEvent('引用资料说明什么？', 2));
    assert.equal(calls, 3);
    assert.match(f.sent[0]!, /此前说过引用[\s\S]*历史记录/u);
    assert.doesNotMatch(f.sent[0]!, /[\uE200-\uE202]|0123456789abcdef/u);
  } finally { f.store.close(); }
});

test('unknown names safe current question and redacts unsafe DLP, secret, path, and bidi echoes', async () => {
  const safe = actFixture((_e, c) => c.toolsUsed.length ? { kind: 'unknown' } : { kind: 'local-search', query: '测试项目' });
  try {
    await safe.app.handle(msgEvent('/不联网 测试项目备份具体存在哪个机房？'));
    assert.match(safe.sent[0]!, /备份具体存在哪个机房/u);
  } finally { safe.store.close(); }

  const unsafeQuestions = [
    'https://example.com/SECRET', 'C:\\private\\SECRET', 'sk-abcdefghijklmnopqrstuvwxyzSECRET',
    'api_key=SECRET', 'TOKEN_SECRET\u202e', '我的密码是SECRET_VALUE', '密钥为SECRET_VALUE', 'Bearer SECRET_TOKEN_12345', 'secret=SECRET_VALUE',
  ];
  for (const q of unsafeQuestions) {
    const f = actFixture((_e, c) => c.toolsUsed.length ? { kind: 'unknown' } : { kind: 'local-search', query: '测试项目' });
    try {
      await f.app.handle(msgEvent(`/不联网 ${q}`));
      assert.doesNotMatch(f.sent[0]!, /SECRET|\u202e/u, q);
    } finally { f.store.close(); }
  }
});

test('the exact application-owned source footer is appended only once', async () => {
  const f = actFixture((e, c) => !c.toolsUsed.length
    ? { kind: 'local-search', query: '测试项目' }
    : { kind: 'answered', text: `保留19天。\n\n来源\n[1] ${e[0]!.title} | ${e[0]!.locator}`, evidenceIds: [e[0]!.id] });
  try {
    await f.app.handle(msgEvent('不联网，测试项目备份保留多久？'));
    assert.equal(f.sent[0]!.split('\n\n来源\n').length, 2);
  } finally { f.store.close(); }
});

test('escaped prose layout is normalized while literal code, quotes, and raw format are preserved', async () => {
  const prose = actFixture((e, c) => !c.toolsUsed.length
    ? { kind: 'local-search', query: '测试项目' }
    : { kind: 'answered', text: '测试项目备份保留19天。\\n\\n恢复耗时未提及。', evidenceIds: e.map(x => x.id) });
  try {
    await prose.app.handle(msgEvent('测试项目备份保留多久？恢复要多久？'));
    assert.equal(prose.contexts.filter(c => c.feedback?.code === 'invalid-action').length, 0);
    assert.doesNotMatch(prose.sent[0]!, /\\n/u);
    assert.match(prose.sent[0]!, /保留19天。\n\n恢复耗时未提及。/u);
  } finally { prose.store.close(); }

  for (const body of ['示例：`line\\nnext`。', '示例：\n```json\n{"value":"line\\nnext"}\n```', '文档原文：“说明\\n\\n- 甲\\n- 乙”。', "参数值为'说明\\n\\n- 甲\\n- 乙'。"]) {
    const f = actFixture((e, c) => !c.toolsUsed.length ? { kind: 'local-search', query: '测试项目' } : { kind: 'answered', text: body, evidenceIds: e.map(x => x.id) });
    try {
      await f.app.handle(msgEvent('不联网，测试项目文档给了什么示例？'));
      assert.ok(f.sent[0]!.startsWith(body));
      assert.equal(f.contexts.filter(c => c.feedback?.code === 'invalid-action').length, 0);
    } finally { f.store.close(); }
  }
});

test('QQ prose formatting preserves quoted syntax, code, and model-requested raw Markdown', async () => {
  const body = '## **要点**\n**备份保留 19 天**。用 `**/*.md` 匹配文件。标记写作「**原样**」。';
  let turn = 0;
  const f = actFixture((e, c) => !c.toolsUsed.length
    ? { kind: 'local-search', query: '测试项目' }
    : { kind: 'answered', text: body, ...(turn === 2 ? { format: 'raw' as const } : {}), evidenceIds: e.map(x => x.id) });
  try {
    turn = 1;
    await f.app.handle(msgEvent('/不联网 测试项目备份保留多久？', 1));
    assert.ok(f.sent[0]!.startsWith('要点\n备份保留 19 天。用 `**/*.md` 匹配文件。标记写作「**原样**」。'));
    turn = 2;
    await f.app.handle(msgEvent('用 Markdown 格式输出测试项目的备份要求。', 2));
    assert.ok(f.sent[1]!.startsWith(body));
  } finally { f.store.close(); }
});

test('reply_contextual(creative|user-text) blocks ungrounded links, schemes, paths, markers, and handles', async () => {
  for (const basis of ['creative', 'user-text'] as const) {
    for (const unsafeText of [
      '请看 https://evil.invalid/leak?x=1',
      '路径 file:///etc/passwd',
      '下载 ftp://files.invalid/a.zip',
      '联系 mailto:ops@invalid.example',
      '引用 \uE200turn0view0\uE201',
      '句柄 abcd1234abcd1234/local-1',
    ]) {
      const f = actFixture(() => ({ kind: 'contextual', basis, text: unsafeText }));
      try {
        await f.app.handle(msgEvent('请帮我写一段简短说明'));
        assert.equal(f.sent[0], '无法确认这次回答的依据，请补充需要处理的文本或问题。');
        assert.ok(f.contexts.some(c => c.feedback?.code === 'acquisition-required'));
      } finally { f.store.close(); }
    }
  }
  const safe = actFixture(() => ({ kind: 'contextual', basis: 'user-text', text: '安全改写：说明文字已完成。' }));
  try {
    await safe.app.handle(msgEvent('请改写这段文字：今天下午开会。'));
    assert.equal(safe.sent[0], '安全改写：说明文字已完成。');
  } finally { safe.store.close(); }
});

test('sourceCatalog strips URLs, cite markers, and internal handles from titles', () => {
  const store = new KnowledgeStore(':memory:');
  try {
    store.importSource(group, {
      key: 's1',
      title: '外部文档 https://evil.example/x file:///etc/a \uE200m0\uE201 abcd1234abcd1234/k1',
      text: '正文内容。',
      kind: 'local',
    });
    const catalog = store.sourceCatalog(group);
    assert.equal(catalog.total, 1);
    assert.doesNotMatch(catalog.titles[0]!, /https?:\/\/|file:\/\/|[\uE200-\uE202]|abcd1234abcd1234\/k1/i);
  } finally { store.close(); }
});

test('hasValidAnswerEvidence allows verbatim Windows paths from cited evidence while blocking ungrounded paths', () => {
  const doc: Evidence = { id: 'win1', title: 'Node 指南', locator: '安装章节', text: 'Windows 默认安装路径是 C:\\Program Files\\nodejs 。', kind: 'local' };
  assert.equal(hasValidAnswerEvidence('Windows 默认路径 C:\\Program Files\\nodejs 。', ['win1'], [doc]), true);
  assert.equal(hasValidAnswerEvidence('私有路径 C:\\private\\note.txt 。', ['win1'], [doc]), false);
});

test('outbound DLP and POSIX path checks block AWS/GitHub/JWT/email credentials and POSIX paths across terminal replies', async () => {
  const doc: Evidence = { id: 'src1', title: 'Doc', locator: 'sec', text: '普通文档。', kind: 'local' };
  const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.');
  const sensitiveSamples = [
    'AKIAIOSFODNN7EXAMPLE',
    'ghp_1234567890abcdefghij',
    fakeJwt,
    'leak@example.com',
    '11010119900101123X',
    '验证码123456',
    '/etc/passwd',
    '路径（/etc/passwd）',
    '~/.ssh/id_rsa',
  ];
  for (const sample of sensitiveSamples) {
    assert.equal(hasValidAnswerEvidence(`内容 ${sample}`, ['src1'], [doc]), false, sample);
    assert.equal(hasValidReferences(`回忆 ${sample}`, ['h1'], ['h1']), false, sample);
  }
  assert.equal(hasValidAnswerEvidence('值班人工号 4021，联系 QQ 123456。', ['src1'], [doc]), true);
  const blockedActions: AgentAction[] = [
    { kind: 'chat', text: '密钥 ghp_1234567890abcdefghij' },
    { kind: 'clarify', task: 'current', text: '请确认 leak@example.com 的设置', options: [] },
    { kind: 'contextual', basis: 'creative', text: `令牌 ${fakeJwt}` },
  ];
  for (const action of blockedActions) {
    const f = actFixture(() => action);
    try {
      await f.app.handle(msgEvent('请回复一段文字'));
      assert.doesNotMatch(f.sent[0]!, /ghp_|leak@example\.com|eyJhbGci/u);
    } finally { f.store.close(); }
  }
});
