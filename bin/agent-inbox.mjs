#!/usr/bin/env node
import { runInit, runStatus, runUninstall, runWatch } from "../src/cli.mjs";
import { startMcpServer } from "../src/mcp-server.mjs";

const [cmd = "serve", ...rest] = process.argv.slice(2);

switch (cmd) {
  case "serve":
    await startMcpServer();
    break;
  case "watch":
    await runWatch(rest);
    break;
  case "init":
    await runInit(rest);
    break;
  case "status":
    await runStatus();
    break;
  case "uninstall":
    await runUninstall(rest);
    break;
  case "-h":
  case "--help":
  case "help":
    console.log(`agent-inbox — Local cross-harness MCP message broker

Usage:
  agent-inbox [serve]              Start stdio MCP server (default)
  agent-inbox init [--only ...]    Register MCP & skill in detected harnesses
  agent-inbox status               Show configured harnesses & online agents
  agent-inbox watch --name <id>    Block until an unread message arrives, print JSON, exit 0
  agent-inbox uninstall [--purge]  Remove MCP config entries (and optionally inbox.db)`);
    break;
  default:
    console.error(`Unknown subcommand: ${cmd}. Run 'agent-inbox --help'.`);
    process.exit(2);
}
