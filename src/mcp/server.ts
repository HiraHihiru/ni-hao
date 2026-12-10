import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { QqbotMcpConfig } from './config.ts';
import { registerQqbotResources } from './resources.ts';
import type { QqbotMcpDeps } from './shared.ts';
import { registerDreamTools } from './tools-dream.ts';
import { registerKnowledgeTools } from './tools-kb.ts';
import { registerOpsTools } from './tools-ops.ts';

export function createQqbotMcpServer(config: QqbotMcpConfig, deps: QqbotMcpDeps = {}): McpServer {
  const server = new McpServer(
    { name: 'qqbot-mcp', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {} } },
  );
  registerKnowledgeTools(server, config, deps);
  registerDreamTools(server, config, deps);
  registerOpsTools(server, config, deps);
  registerQqbotResources(server, config, deps);
  return server;
}
