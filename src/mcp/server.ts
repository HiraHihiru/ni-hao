import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { QqbotMcpConfig } from './config.ts';
import { registerQqbotResources } from './resources.ts';
import type { QqbotMcpDeps } from './shared.ts';
import { McpReadonlyStorePool } from './store-pool.ts';
import { registerDreamTools } from './tools-dream.ts';
import { registerKnowledgeTools } from './tools-kb.ts';
import { registerOpsTools } from './tools-ops.ts';

export function createQqbotMcpServer(config: QqbotMcpConfig, deps: QqbotMcpDeps = {}): McpServer {
  const readonlyPool = deps.readonlyPool ?? new McpReadonlyStorePool();
  const scopedDeps: QqbotMcpDeps = { ...deps, readonlyPool };
  const server = new McpServer(
    { name: 'qqbot-mcp', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {} } },
  );
  registerKnowledgeTools(server, config, scopedDeps);
  registerDreamTools(server, config, scopedDeps);
  registerOpsTools(server, config, scopedDeps);
  registerQqbotResources(server, config, scopedDeps);

  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    try {
      prevOnClose?.();
    } finally {
      readonlyPool.close();
    }
  };
  const origClose = server.close.bind(server);
  server.close = async () => {
    try {
      await origClose();
    } finally {
      readonlyPool.close();
    }
  };
  return server;
}
