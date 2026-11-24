import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { defaultHome } from "../config.ts";
import { DomodClient, endpointFor } from "./client.ts";
import { mcpServer } from "./server.ts";

/**
 * `main.ts mcp`: an MCP server on stdio for a client such as Claude Code, talking to the running domod over its socket.
 * It only reads; it never starts a daemon, writes under the Domo home, or loads its keys. Stdout carries JSON-RPC only.
 */
export async function runMcp(): Promise<void> {
  const server = mcpServer(new DomodClient(endpointFor(defaultHome())));
  const transport = new StdioServerTransport();
  // The client closing stdin ends the session; a wait_task in flight goes with it.
  process.stdin.on("end", () => process.exit(0));
  await server.connect(transport);
}
