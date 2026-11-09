import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowContextual, ambiguousUrlInstruction, publicCapabilities, renderPreferences, renderPublicInfo, requestedUrls } from '../src/task-context.ts';

test('literal URLs exclude punctuation and private targets and retain real Unicode paths', () => {
  assert.deepEqual(requestedUrls('看 https://example.com/文章，和 (https://example.org/a(b))。'), ['https://example.com/%E6%96%87%E7%AB%A0', 'https://example.org/a(b)']);
  assert.deepEqual(requestedUrls('https://user:pass@example.com https://127.0.0.1/ https://[fd00::1]/ https://localhost/ http://example.com/'), []);
  assert.deepEqual(requestedUrls('https://one.example https://two.example https://three.example'), ['https://one.example/', 'https://two.example/']);
  assert.deepEqual(requestedUrls('https://example.com/a#fragment https://example.com/a'), ['https://example.com/a']);
});

test('an instruction attached as a URL path requests clarification without guessing a different resource', () => {
  const question = 'https://www.agentready.org/看一下这篇文章';
  assert.equal(ambiguousUrlInstruction(question), true);
  assert.deepEqual(requestedUrls(question), []);
  assert.equal(ambiguousUrlInstruction('https://example.com/中文文章'), false);
});

test('public self data exposes only supplied public configuration and capability availability', () => {
  assert.equal(renderPublicInfo({ provider: 'gateway', configuredModel: 'configured-alias' }), '当前配置的模型提供方：gateway\n当前配置的模型名称：configured-alias');
  assert.equal(publicCapabilities(false).includes('公开网页搜索'), false);
  assert.equal(publicCapabilities(true).includes('公开网页搜索'), true);
  assert.equal(renderPreferences([]), '你在当前群尚未为本人保存显式偏好。');
  assert.equal(renderPreferences([{ id: 'p1', text: '回答简洁' }]), '你在当前群为本人保存的显式偏好：\n- 回答简洁');
});

test('contextual admission requires user-owned text or explicit creation rather than fact queries', () => {
  assert.equal(allowContextual('请总结以下内容：这是我写的第一段文字，想表达一个简单观点。', 'user-text'), true);
  assert.equal(allowContextual('请总结一下某公司最近的新闻', 'user-text'), false);
  assert.equal(allowContextual('请总结以下内容：https://example.com/article', 'user-text'), false);
  assert.equal(allowContextual('帮我写一个故事，主角是一只猫', 'creative'), true);
  assert.equal(allowContextual('这首诗是谁写的', 'creative'), false);
});
