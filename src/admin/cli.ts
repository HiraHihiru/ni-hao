import { safeErrorMessage } from '../mcp/shared.ts';
import { parseAdminArgs } from './config.ts';
import { createWindowsDpapiCipher, readEncryptedSecret } from './secret-store.ts';
import { createAdminServer } from './server.ts';

const HELP_TEXT = [
  'qqbot-admin (local HTTP admin server)',
  'Usage:',
  '  node src/admin/cli.ts [--state-file <admin-state.json>] [--host 127.0.0.1] [--port 4310] [--ui-dir <dir>] [--token <str>] [--readonly]',
  '  node src/admin/cli.ts --manifest <deployment.json> [--host 127.0.0.1] [--port 4310] [--backup-dir <dir>] [--inventory <services.json>] [--onebot-webui-url <url>] [--onebot-ws-url <ws-url>] [--ui-dir <dir>] [--token <str>] [--readonly]',
  '  node src/admin/cli.ts --db <knowledge.sqlite> (--group <id> | --groups <id1,id2,...>) [--host 127.0.0.1] [--port 4310] [--backup-dir <dir>] [--readonly]',
  'Env fallbacks: QQBOT_ADMIN_STATE_FILE, QQBOT_ADMIN_HOST, QQBOT_ADMIN_PORT, QQBOT_ADMIN_TOKEN, QQBOT_ADMIN_BACKUP_DIR, QQBOT_ADMIN_ONEBOT_WEBUI_URL, QQBOT_ADMIN_ONEBOT_WS_URL/ONEBOT_WS_URL, QQBOT_ADMIN_ONEBOT_TOKEN/ONEBOT_TOKEN, QQBOT_ADMIN_UI_DIR',
].join('\n');

async function main(): Promise<void> {
  const parsed = parseAdminArgs(process.argv.slice(2), process.env);
  if (parsed.help) {
    process.stderr.write(`${HELP_TEXT}\n`);
    return;
  }

  let { config } = parsed;
  if (!config.setupRequired && config.workspaceDir && config.onebotEnabled && !config.onebotToken) {
    try {
      const token = await readEncryptedSecret(config.workspaceDir, 'onebot-token', createWindowsDpapiCipher());
      if (token) config = { ...config, onebotToken: token };
    } catch {
      // Ignore DPAPI read errors on startup; user can re-save token in Settings.
    }
  }
  const server = createAdminServer(config);

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    server.close(() => {
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(config.port, config.host, () => {
      server.off('error', rejectPromise);
      resolvePromise();
    });
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : config.port;
  process.stderr.write(`qqbot-admin listening on http://${config.host}:${actualPort} (readonly=${config.readonly}, authRequired=${Boolean(config.token)})\n`);
}

main().catch(error => {
  process.stderr.write(`${safeErrorMessage(error)}\n`);
  process.exitCode = 1;
});
