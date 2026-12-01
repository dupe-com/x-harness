#!/usr/bin/env node
import {
  runCoord,
  runHandoff,
  runHook,
  runInit,
  runMemory,
  runOrch,
  runStatus,
  runTriage,
  runUninstall,
  runWatch,
} from "../src/cli.mjs";
import { startMcpServer } from "../src/mcp-server.mjs";

const [cmd = "serve", ...rest] = process.argv.slice(2);

switch (cmd) {
  case "serve":
    await startMcpServer();
    break;
  case "watch":
    await runWatch(rest);
    break;
  case "hook":
    await runHook(rest);
    break;
  case "init":
    await runInit(rest);
    break;
  case "status":
    await runStatus();
    break;
  case "memory":
    await runMemory(rest);
    break;
  case "handoff":
    await runHandoff(rest);
    break;
  case "coord":
    await runCoord(rest);
    break;
  case "triage":
    await runTriage(rest);
    break;
  case "orch":
    await runOrch(rest);
    break;
  case "uninstall":
    await runUninstall(rest);
    break;
  case "-h":
  case "--help":
  case "help":
    console.log(`x-harness — Local cross-harness runtime for AI coding agents

Usage:
  x-harness [serve]                                Start stdio MCP server (default)
  x-harness init [--only ...] [--no-hooks]         Register MCP, hooks, canonical ~/.agents skills & symlinks
  x-harness status                                 Show harnesses, hooks, skills, workstreams & online agents
  x-harness watch --name <id>                      Block until an unread message arrives, print JSON, exit 0
  x-harness hook --harness <h> --event <e>         Lifecycle hook (unread injection, memory/handoff load, budget guard)
  x-harness coord <status|upsert|remove|board|sessions> [ws]
                                                   Manage workstream status items, board log & live sessions
  x-harness triage [--list|--json|answer|snooze]   Human triage inbox across all workstreams (interactive TUI or CLI)
  x-harness orch <check|record|digest>             Zero-token Orchestrator gate, capped action log & <=40L digest
  x-harness memory [status|link|path] [--cwd <d>]  Manage repo-keyed cross-harness memory & Claude symlinks
  x-harness handoff [status|path] [--cwd <d>]      Inspect canonical cross-harness handoffs
  x-harness uninstall [--purge] [--keep-skill]     Remove MCP, hook & skill entries (and optionally state DB)`);
    break;
  default:
    console.error(`Unknown subcommand: ${cmd}. Run 'x-harness --help'.`);
    process.exit(2);
}
