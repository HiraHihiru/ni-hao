import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseMcpArgs } from './config.ts';
import { safeErrorMessage } from './shared.ts';
import { createQqbotMcpServer } from './server.ts';

const HELP_TEXT = [
  'qqbot-mcp (local stdio MCP server)',
  'Usage:',
  '  node src/mcp/cli.ts --manifest <deployment.json> [--readonly] [--inventory <services.json>] [--capture-dir <dir>] [--eval-drafts-dir <dir>]',
  '  node src/mcp/cli.ts --db <knowledge.sqlite> [--group <id>] [--groups <id1,id2,...>] [--readonly] [--inventory <services.json>] [--capture-dir <dir>] [--eval-drafts-dir <dir>]',
  'Env fallbacks: QQBOT_MCP_MANIFEST, QQBOT_MCP_DB, QQBOT_MCP_GROUP, QQBOT_MCP_GROUPS, QQBOT_MCP_READONLY, QQBOT_MCP_INVENTORY, QQBOT_MCP_CAPTURE_DIR, QQBOT_MCP_EVAL_DRAFTS_DIR',
].join('\n');

async function main(): Promise<void> {
  const parsed = parseMcpArgs(process.argv.slice(2), process.env);
  if (parsed.help) {
    process.stderr.write(`${HELP_TEXT}\n`);
    return;
  }
  const server = createQqbotMcpServer(parsed.config);
  const transport = new StdioServerTransport();
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void server.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await server.connect(transport);
}

main().catch(error => {
  process.stderr.write(`${safeErrorMessage(error)}\n`);
  process.exitCode = 1;
});
