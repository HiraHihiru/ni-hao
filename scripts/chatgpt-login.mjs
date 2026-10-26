import { spawn } from 'node:child_process';
import { chatGPTClient } from '../src/chatgpt.ts';

const client = chatGPTClient(url => {
  if (new URL(url).origin !== 'https://auth.openai.com') throw new Error('Unexpected sign-in host');
  const encoded = Buffer.from(url, 'utf8').toString('base64');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))`], { windowsHide: true, stdio: 'ignore' });
  child.on('error', () => client.cancelSignIn());
  child.unref();
  console.log('Continue with ChatGPT: 请在浏览器授权使用 ChatGPT 套餐。');
});

try {
  let session = await client.getSession();
  if (!session.sharing) session = await client.signIn({ signal: AbortSignal.timeout(10 * 60_000) });
  if (!session.sharing) throw new Error('ChatGPT plan permission was not granted');
  const models = await client.listModels({ signal: AbortSignal.timeout(20_000) });
  if (!models.some(model => model.slug === 'gpt-6-luna')) throw new Error('GPT-6 Luna is unavailable for this account');
  console.log(JSON.stringify({ provider: 'chatgpt-plan', planUsageEnabled: true, model: 'gpt-6-luna', reasoning: 'low', inferenceVerified: false, manageUsage: 'https://chatgpt.com/settings/usage' }));
} catch (error) {
  console.error(JSON.stringify({ code: error.code ?? 'sign-in-failed', httpStatus: error.status }));
  process.exitCode = 1;
}
