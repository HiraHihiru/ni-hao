import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Assistant } from '../src/agent/assistant.ts';
import { groupScope, type AgentAction, type AgentContext, type AnswerModel, type Evidence, type Supplement } from '../src/agent/domain.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';

const group = groupScope('101');
const msgEvent = (text = '引用资料说明什么？', messageId = 1) => ({
  post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: messageId,
  message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }],
});

function fixture(model: AnswerModel, supplement?: Supplement) {
  const store = new KnowledgeStore(':memory:');
  store.importSource(group, { key: 'guide', title: '引用资料', text: '引用必须使用实际来源。测试项目备份保留19天。', kind: 'local' });
  const sent: string[] = [];
  const app = new Assistant({
    store, model, selfId: '42', groups: new Set([group]),
    ...(supplement ? { supplement } : {}),
    transport: { async send(_q, text) { sent.push(text); return { kind: 'confirmed', messageId: String(sent.length) }; } },
  });
  return { store, app, sent };
}

function actFixture(decide: (evidence: readonly Evidence[], context: AgentContext) => AgentAction, supplement?: Supplement) {
  const contexts: AgentContext[] = [];
  const f = fixture({
    async answer() { throw new Error('Agent only'); },
    async act(_q, evidence, _step, context) { contexts.push(context); return decide(evidence, context); },
  }, supplement);
  return { ...f, contexts };
}

test('citation boundary rejects provider syntax, scoped handles, missing citations, and unacquired URLs or paths', async () => {
  for (const badText of ['说明citesource', '说明cite', '说明source', '说明', '说明 0123456789abcdef/web:source', '说明 0123456789ABCDEF/source']) {
    const f = actFixture((e, c) => !c.toolsUsed.length
      ? { kind: 'local-search', query: '引用' }
      : { kind: 'answered', text: badText, evidenceIds: e.map(i => i.id) });
    try {
      await f.app.handle(msgEvent());
      assert.equal(f.sent.length, 1);
      assert.doesNotMatch(f.sent[0]!, /说明|[\uE200-\uE202]|0123456789abcdef/iu, badText);
    } finally { f.store.close(); }
  }

  const allowedOrdinary = actFixture((e, c) => !c.toolsUsed.length
    ? { kind: 'local-search', query: '引用' }
    : { kind: 'answered', text: 'cite 是一个普通英文单词。普通私用符号\uE300仍可出现。', evidenceIds: e.map(i => i.id) });
  try {
    await allowedOrdinary.app.handle(msgEvent());
    assert.ok(allowedOrdinary.sent[0]!.startsWith('cite 是一个普通英文单词。普通私用符号\uE300仍可出现。'));
  } finally { allowedOrdinary.store.close(); }

  for (const badIds of [['missing'], []] as string[][]) {
    const f = actFixture((_e, c) => !c.toolsUsed.length
      ? { kind: 'local-search', query: '引用' }
      : { kind: 'answered', text: '普通回答。', evidenceIds: badIds });
    try {
      await f.app.handle(msgEvent());
      assert.doesNotMatch(f.sent[0]!, /普通回答。/u);
    } finally { f.store.close(); }
  }

  const cited: Evidence = { id: 'web:72', title: 'Issue #72', locator: '公开网页', text: '入口：https://invite.linuxdo.org/ 。', kind: 'web', url: 'https://github.com/linux-do/override/issues/72' };
  const uncited: Evidence = { id: 'web:other', title: '其他页面', locator: '公开网页', text: '另有入口 https://other.example/hidden', kind: 'web', url: 'https://other.example/page' };
  const webSup: Supplement = { async retrieve() { return { kind: 'evidence', evidence: [cited, uncited] }; } };

  for (const goodText of ['入口：https://invite.linuxdo.org/ 。', '已读取 https://github.com/linux-do/override/issues/72 正文。']) {
    const f = actFixture((_e, c) => !c.toolsUsed.length
      ? { kind: 'search', query: 'Issue 72' }
      : { kind: 'answered', text: goodText, evidenceIds: ['web:72'] }, webSup);
    try {
      await f.app.handle(msgEvent('请查 Issue 72'));
      assert.ok(f.sent[0]!.startsWith(goodText), goodText);
    } finally { f.store.close(); }
  }

  for (const bad of ['https://ungrounded.example/fake', 'https://other.example/hidden', 'file:///etc/passwd', 'C:\\private\\note.txt', '\\\\server\\guide']) {
    const f = actFixture((_e, c) => !c.toolsUsed.length
      ? { kind: 'search', query: 'Issue 72' }
      : { kind: 'answered', text: `详见 ${bad} 。`, evidenceIds: ['web:72'] }, webSup);
    try {
      await f.app.handle(msgEvent('请查 Issue 72'));
      assert.doesNotMatch(f.sent[0]!, /详见/u, bad);
    } finally { f.store.close(); }
  }
});

for (const corrected of [true, false]) {
  test(`cited agent reply ${corrected ? 'repairs' : 'blocks'} provider syntax within one correction`, async () => {
    let calls = 0;
    const f = actFixture((evidence) => {
      calls++;
      if (calls === 1) return { kind: 'local-search', query: '引用' };
      return { kind: 'answered', text: calls === 3 && corrected ? '引用必须使用实际来源。' : '引用必须使用实际来源。cite0123456789abcdef/source', evidenceIds: evidence.map(i => i.id) };
    });
    try {
      await f.app.handle(msgEvent());
      assert.equal(f.sent.length, 1);
      assert.doesNotMatch(f.sent[0]!, /[\uE200-\uE202]|0123456789abcdef/u);
      if (corrected) {
        assert.match(f.sent[0]!, /实际来源[\s\S]*来源\n\[1\] 引用资料/u);
      } else {
        assert.doesNotMatch(f.sent[0]!, /实际来源/u);
      }
    } finally { f.store.close(); }
  });
}

test('answer-only path cannot publish provider citation metadata', async () => {
  const f = fixture({ async answer(_q, evidence) { return { kind: 'answered', text: '引用必须使用实际来源。cite0123456789abcdef/source', evidenceIds: evidence.map(i => i.id) }; } });
  try {
    await f.app.handle(msgEvent());
    assert.equal(f.sent.length, 1);
    assert.doesNotMatch(f.sent[0]!, /实际来源|[\uE200-\uE202]|0123456789abcdef/u);
  } finally { f.store.close(); }
});

test('history recall shares provider syntax rejection and can repair', async () => {
  let turn = 0;
  let recallStep = 0;
  const f = actFixture((evidence, context) => {
    if (turn === 1) {
      return !context.toolsUsed.length
        ? { kind: 'local-search', query: '引用' }
        : { kind: 'answered', text: '引用必须对应实际资料。', evidenceIds: evidence.map(i => i.id) };
    }
    recallStep++;
    if (recallStep === 1) return { kind: 'history-search', query: '引用' };
    return { kind: 'recalled', text: recallStep === 2 ? '此前说过引用。cite0123456789abcdef/history' : '此前说过引用。', historyIds: context.recalled!.map(h => h.id) };
  });
  try {
    turn = 1;
    await f.app.handle(msgEvent('引用怎么做', 1));
    turn = 2;
    await f.app.handle(msgEvent('引用资料说明什么？', 2));
    assert.match(f.sent[1]!, /此前说过引用[\s\S]*历史记录/u);
    assert.doesNotMatch(f.sent[1]!, /[\uE200-\uE202]|0123456789abcdef/u);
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

test('escaped prose layout is normalized while literal code and quotes are preserved', async () => {
  const prose = actFixture((e, c) => !c.toolsUsed.length
    ? { kind: 'local-search', query: '测试项目' }
    : { kind: 'answered', text: '测试项目备份保留19天。\\n\\n恢复耗时未提及。', evidenceIds: e.map(x => x.id) });
  try {
    await prose.app.handle(msgEvent('测试项目备份保留多久？恢复要多久？'));
    assert.doesNotMatch(prose.sent[0]!, /\\n/u);
    assert.match(prose.sent[0]!, /保留19天。\n\n恢复耗时未提及。/u);
  } finally { prose.store.close(); }

  for (const body of ['示例：`line\\nnext`。', '示例：\n```json\n{"value":"line\\nnext"}\n```', '文档原文：“说明\\n\\n- 甲\\n- 乙”。', "参数值为'说明\\n\\n- 甲\\n- 乙'。"]) {
    const f = actFixture((e, c) => !c.toolsUsed.length ? { kind: 'local-search', query: '测试项目' } : { kind: 'answered', text: body, evidenceIds: e.map(x => x.id) });
    try {
      await f.app.handle(msgEvent('不联网，测试项目文档给了什么示例？'));
      assert.ok(f.sent[0]!.startsWith(body));
    } finally { f.store.close(); }
  }
});

test('QQ prose formatting preserves quoted syntax, code, dunder identifiers, and model-requested raw Markdown', async () => {
  const body = '## **要点**\n**备份保留 19 天**。用 `**/*.md` 匹配文件。Python 的 __init__ 和 __name__ 保留，__重点内容__ 与 __bold text__ 去除下划线。标记写作「**原样**」。';
  let turn = 0;
  const f = actFixture((e, c) => !c.toolsUsed.length
    ? { kind: 'local-search', query: '测试项目' }
    : { kind: 'answered', text: body, ...(turn === 2 ? { format: 'raw' as const } : {}), evidenceIds: e.map(x => x.id) });
  try {
    turn = 1;
    await f.app.handle(msgEvent('/不联网 测试项目备份保留多久？', 1));
    assert.ok(f.sent[0]!.startsWith('要点\n备份保留 19 天。用 `**/*.md` 匹配文件。Python 的 __init__ 和 __name__ 保留，重点内容 与 bold text 去除下划线。标记写作「**原样**」。'));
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
        assert.equal(f.sent.length, 1);
        assert.doesNotMatch(f.sent[0]!, /evil\.invalid|file:\/\/|ftp:\/\/|mailto:|[\uE200-\uE202]|abcd1234abcd1234/u);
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

test('grounded answers allow verbatim Windows/POSIX paths, mailto, ftp, and emails from cited evidence while blocking ungrounded ones', async () => {
  const docText = 'Windows 默认安装路径是 C:\\Program Files\\nodejs ；Linux 配置在 /etc/nginx/nginx.conf ，联系 hr@corp.com 或 mailto:hr@corp.com ，镜像 ftp://mirror.example/pkg 。';
  for (const goodText of [
    'Windows 默认路径 C:\\Program Files\\nodejs 。',
    'Linux 配置位于 /etc/nginx/nginx.conf 。',
    '请联系 hr@corp.com （mailto:hr@corp.com），包在 ftp://mirror.example/pkg 。',
  ]) {
    const f = actFixture((e, c) => !c.toolsUsed.length
      ? { kind: 'local-search', query: 'Nginx' }
      : { kind: 'answered', text: goodText, evidenceIds: e.map(i => i.id) });
    f.store.importSource(group, { key: 'win1', title: 'Node & Nginx 指南', text: docText, kind: 'local' });
    try {
      await f.app.handle(msgEvent('不联网，Node & Nginx 指南怎么配置？'));
      assert.ok(f.sent[0]!.startsWith(goodText), goodText);
    } finally { f.store.close(); }
  }

  for (const badText of [
    '私有路径 C:\\private\\note.txt 。',
    '未引用路径 /etc/shadow 。',
    '未引用邮箱 leak@example.com 。',
  ]) {
    const f = actFixture((e, c) => !c.toolsUsed.length
      ? { kind: 'local-search', query: 'Nginx' }
      : { kind: 'answered', text: badText, evidenceIds: e.map(i => i.id) });
    f.store.importSource(group, { key: 'win1', title: 'Node & Nginx 指南', text: docText, kind: 'local' });
    try {
      await f.app.handle(msgEvent('不联网，Node & Nginx 指南怎么配置？'));
      assert.doesNotMatch(f.sent[0]!, /C:\\private\\note\.txt|\/etc\/shadow|leak@example\.com/u, badText);
    } finally { f.store.close(); }
  }
});

test('outbound DLP and POSIX path checks block AWS/GitHub/JWT/email credentials and POSIX paths across terminal replies', async () => {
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
    const ans = actFixture((e, c) => !c.toolsUsed.length
      ? { kind: 'local-search', query: '引用' }
      : { kind: 'answered', text: `内容 ${sample}`, evidenceIds: e.map(i => i.id) });
    try {
      await ans.app.handle(msgEvent('不联网，引用资料说明什么？'));
      assert.doesNotMatch(ans.sent[0]!, /内容 /u, `answered: ${sample}`);
    } finally { ans.store.close(); }

    let turn = 0;
    const rec = actFixture((e, c) => {
      if (turn === 1) {
        return !c.toolsUsed.length
          ? { kind: 'local-search', query: '引用' }
          : { kind: 'answered', text: '普通文档。', evidenceIds: e.map(i => i.id) };
      }
      return !c.toolsUsed.length
        ? { kind: 'history-search', query: '普通' }
        : { kind: 'recalled', text: `回忆 ${sample}`, historyIds: c.recalled!.map(h => h.id) };
    });
    try {
      turn = 1;
      await rec.app.handle(msgEvent('普通文档是什么？', 1));
      turn = 2;
      await rec.app.handle(msgEvent('刚才怎么说的？', 2));
      assert.doesNotMatch(rec.sent[1]!, /回忆 /u, `recalled: ${sample}`);
    } finally { rec.store.close(); }
  }

  const allowedAnswer = actFixture((e, c) => !c.toolsUsed.length
    ? { kind: 'local-search', query: '引用' }
    : { kind: 'answered', text: '值班人工号 4021，联系 QQ 123456。', evidenceIds: e.map(i => i.id) });
  try {
    await allowedAnswer.app.handle(msgEvent('不联网，引用资料说明什么？'));
    assert.ok(allowedAnswer.sent[0]!.startsWith('值班人工号 4021，联系 QQ 123456。'));
  } finally { allowedAnswer.store.close(); }

  const blockedActions: AgentAction[] = [
    { kind: 'chat', text: '密钥 ghp_1234567890abcdefghij' },
    { kind: 'chat', text: '请点击 https://evil.example/phish' },
    { kind: 'clarify', task: 'current', text: '请确认 leak@example.com 的设置', options: [] },
    { kind: 'clarify', task: 'current', text: '请选择接口', options: ['https://evil.example/a', 'https://evil.example/b'] },
    { kind: 'contextual', basis: 'creative', text: `令牌 ${fakeJwt}` },
  ];
  for (const action of blockedActions) {
    const f = actFixture(() => action);
    try {
      await f.app.handle(msgEvent('请回复一段文字'));
      assert.doesNotMatch(f.sent[0]!, /ghp_|leak@example\.com|eyJhbGci|evil\.example/u);
    } finally { f.store.close(); }
  }
  const allowedHelp = actFixture(() => ({ kind: 'chat', text: '请直接发送 https:// 开头的公开链接。' }));
  try {
    await allowedHelp.app.handle(msgEvent('怎么让你看网页？'));
    assert.equal(allowedHelp.sent[0], '请直接发送 https:// 开头的公开链接。');
  } finally { allowedHelp.store.close(); }
});
