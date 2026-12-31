#!/usr/bin/env node
import {
  runAgyRemoteControl,
  runCall,
  runCoord,
  runHandoff,
  runHook,
  runInit,
  runLaunch,
  runMemory,
  runMessages,
  runMigrateKeys,
  runOrch,
  runPrWatch,
  runSitrep,
  runStatus,
  runStatusLine,
  runTriage,
  runUninstall,
  runUpdate,
  runVersion,
  runWatch,
} from "../src/cli.mjs";
import { startMcpServer } from "../src/mcp-server.mjs";

let [cmd = "serve", ...rest] = process.argv.slice(2);

// `--help` on any command prints help and does nothing else. Without this, `launch --help` opens a
// real session. These commands print their own usage.
const beforeDashes = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
if (beforeDashes.some((a) => a === "--help" || a === "-h") && !["search", "update", "upgrade", "migrate-keys"].includes(cmd)) {
  cmd = "help";
}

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
  case "update":
  case "upgrade":
    await runUpdate(rest);
    break;
  case "-v":
  case "--version":
  case "version":
    runVersion();
    break;
  case "status":
    await runStatus();
    break;
  case "statusline":
    await runStatusLine(rest);
    break;
  case "sitrep":
    await runSitrep(rest);
    break;
  case "messages":
    await runMessages(rest);
    break;
  case "search": {
    // Loaded on demand, so hooks and every other command start without it.
    const { runSearch } = await import("../src/search.mjs");
    process.exitCode = await runSearch(rest);
    break;
  }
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
  case "agy-remote-control":
    await runAgyRemoteControl(rest);
    break;
  case "launch":
    await runLaunch(rest);
    break;
  case "call":
    await runCall(rest);
    break;
  case "pr-watch":
    await runPrWatch(rest);
    break;
  case "uninstall":
    await runUninstall(rest);
    break;
  case "migrate-keys":
    await runMigrateKeys(rest);
    break;
  case "-h":
  case "--help":
  case "help":
    console.log(`x-harness — Cross-harness messaging, memory & handoffs for AI coding agents

Everyday commands:
  x-harness init [--only ...] [--no-hooks]         Set up MCP, hooks & skills for detected harnesses
  x-harness update [--check] [--no-pull] [--json]  Update to the latest x-harness, show what's new & re-sync (alias: upgrade)
  x-harness status                                 Show version, configured harnesses, memory & online sessions
  x-harness --version                              Show installed x-harness version & git commit
  x-harness statusline [install [--only agy,claude]] [--brief]
                                                   Render or wire the built-in 2-line terminal status line
  x-harness sitrep [list|show|statusline|refresh|dump]
                                                   AI-distilled 1-line session briefs (lean Haiku) & SSH fleet view
  x-harness messages [--follow] [--limit N] [--agent <name>]
                                                   Live human-facing message & delivery/read receipt feed
  x-harness search '<question>' [--project <p>] [--harness <h>] [--days N] [--limit N] [--json]
                                                   Find past Claude, Codex & agy sessions by what was said
  x-harness memory [status|link|path] [--cwd <d>]  Inspect or link shared repo memory (~/.agents/memory)
  x-harness handoff [status|path --rotate]         Inspect or rotate a cross-harness handoff note
  x-harness handoff candidates [--json]            List live lanes by context size: which should hand off
  x-harness watch --name <id>                      Block until a message arrives, print JSON, exit 0
  x-harness call <tool> ['<json>'] [--list]        Shell fallback to invoke any x-harness MCP tool directly
  x-harness uninstall [--purge] [--keep-skill]     Remove MCP, hook & skill entries

Multi-agent workstreams (optional):
  x-harness coord <status|upsert|remove|board|sessions> [ws]
  x-harness triage [--list|--json|answer|snooze]   Interactive human triage inbox across workstreams
  x-harness orch <check|record|digest>             Zero-token Orchestrator gate & <=40L rollup digest
  x-harness launch [name] --harness <h> --role <r> Launch a session in tmux or directly
  x-harness pr-watch [--once|--interval <s>]       Route GitHub PR CI/review/conflict updates to builders
  x-harness migrate-keys [--dry-run] [--db <path>] [--json]
                                                   Rename bare workstream names to <project>/<ws> keys

Internal (wired automatically by init):
  x-harness [serve]                                Start stdio MCP server
  x-harness hook --harness <h> --event <e>         Lifecycle hook handler`);
    break;
  default:
    console.error(`Unknown subcommand: ${cmd}. Run 'x-harness --help'.`);
    process.exit(2);
}
