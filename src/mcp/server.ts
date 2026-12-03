import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MuseService } from "../muse/muse-service.js";
import { PACKAGE_VERSION, SERVER_NAME } from "../version.js";
import { MUSE_AGENT_INSTRUCTIONS } from "./agent-contract.js";
import { registerAccountTools } from "./tools/account-tools.js";
import { registerChatTools } from "./tools/chat-tools.js";
import { registerGenerationTools } from "./tools/generation-tools.js";
import { registerJobTools } from "./tools/job-tools.js";

export interface MuseMcpServerOptions {
  muse: MuseService;
}

export function createMuseMcpServer({ muse }: MuseMcpServerOptions): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: PACKAGE_VERSION,
      description:
        "Deti's modular MCP server for Meta Muse (https://muse.ai) chat, Hatch VM tasks, image generation, and video generation.",
    },
    {
      instructions: MUSE_AGENT_INSTRUCTIONS,
    },
  );

  registerAccountTools(server, muse);
  registerChatTools(server, muse);
  registerGenerationTools(server, muse);
  registerJobTools(server, muse);

  return server;
}
