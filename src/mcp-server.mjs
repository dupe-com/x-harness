import { createInboxSession } from "./core.mjs";
import { openDatabase } from "./db.mjs";

const TOOLS = [
  {
    name: "inbox_whoami",
    description:
      "Show this session's current agent-inbox handle, harness (agy/claude/codex/opencode/cursor), repo branch, and unread message count.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "inbox_register",
    description:
      "Claim or rename this session's handle in the shared cross-harness agent inbox (e.g. 'agy-review', 'claude-api', 'codex-tests') and optionally set a 1-line summary of what you are working on.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Short handle for this session (letters, digits, '.', '_', '-').",
        },
        summary: {
          type: "string",
          description: "Optional 1-line summary of what this session is working on.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "inbox_list_agents",
    description:
      "List active agent sessions across all harnesses (Antigravity, Claude Code, Codex, OpenCode, Cursor) connected to the local agent inbox.",
    inputSchema: {
      type: "object",
      properties: {
        include_offline: {
          type: "boolean",
          description: "Include recently seen offline sessions (default false).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "inbox_send",
    description:
      "Send a message to another agent session by handle (or '*' to broadcast to all online agents). Set wait_for_reply_seconds to send AND wait for a reply on the same thread in a single call.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "Recipient agent handle (from inbox_list_agents) or '*' for broadcast.",
        },
        body: {
          type: "string",
          description: "Message body.",
        },
        subject: {
          type: "string",
          description: "Optional short subject line.",
        },
        thread_id: {
          type: "string",
          description: "Optional thread ID to reply within an existing conversation.",
        },
        priority: {
          type: "string",
          enum: ["low", "normal", "urgent"],
          description: "Message priority (default 'normal').",
        },
        wait_for_reply_seconds: {
          type: "number",
          description:
            "Optional: block up to N seconds (max 110) waiting for a reply on this thread before returning.",
        },
      },
      required: ["to", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "inbox_check",
    description:
      "Read unread (or recent) messages addressed to this session. Marks returned messages as read by default.",
    inputSchema: {
      type: "object",
      properties: {
        include_read: {
          type: "boolean",
          description: "Include already-read messages (default false).",
        },
        thread_id: {
          type: "string",
          description: "Optional filter by thread ID.",
        },
        from: {
          type: "string",
          description: "Optional filter by sender handle.",
        },
        limit: {
          type: "integer",
          description: "Max messages to return (default 50, max 200).",
        },
        mark_read: {
          type: "boolean",
          description: "Mark returned messages as read (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "inbox_wait",
    description:
      "Wait until a new unread message arrives for this session (polls SQLite every 200ms up to timeout_seconds). For idle-session auto-wakeup without blocking a turn, run `agent-inbox watch --name <handle>` as a background shell task instead.",
    inputSchema: {
      type: "object",
      properties: {
        timeout_seconds: {
          type: "number",
          description: "Max seconds to wait (default 30, max 110).",
        },
        thread_id: {
          type: "string",
          description: "Optional thread ID to wait on.",
        },
        from: {
          type: "string",
          description: "Optional sender handle to wait on.",
        },
      },
      additionalProperties: false,
    },
  },
];

function writeResponse(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

export async function startMcpServer() {
  const db = await openDatabase();
  const session = createInboxSession(db);

  async function handleToolCall(name, args) {
    session.touchSelf();
    switch (name) {
      case "inbox_whoami":
        return session.whoami();
      case "inbox_register": {
        const res = session.registerSelf(
          String(args.name ?? ""),
          args.summary !== undefined ? String(args.summary) : undefined
        );
        return {
          ...res,
          ...session.whoami(),
        };
      }
      case "inbox_list_agents": {
        const agents = session.listAgents(Boolean(args.include_offline ?? false));
        return { self: session.name, count: agents.length, agents };
      }
      case "inbox_send":
        return await session.sendMessage({
          to: String(args.to ?? ""),
          body: String(args.body ?? ""),
          subject: args.subject !== undefined ? String(args.subject) : undefined,
          threadId: args.thread_id !== undefined ? String(args.thread_id) : undefined,
          priority: args.priority !== undefined ? String(args.priority) : undefined,
          waitForReplySeconds:
            args.wait_for_reply_seconds !== undefined
              ? Number(args.wait_for_reply_seconds)
              : undefined,
        });
      case "inbox_check": {
        const messages = session.fetchMessages({
          includeRead: Boolean(args.include_read ?? false),
          threadId: args.thread_id !== undefined ? String(args.thread_id) : undefined,
          from: args.from !== undefined ? String(args.from) : undefined,
          limit: args.limit !== undefined ? Number(args.limit) : undefined,
          markRead: args.mark_read !== undefined ? Boolean(args.mark_read) : true,
        });
        return { self: session.name, count: messages.length, messages };
      }
      case "inbox_wait":
        return await session.waitForMessages({
          timeoutSeconds: args.timeout_seconds !== undefined ? Number(args.timeout_seconds) : 30,
          threadId: args.thread_id !== undefined ? String(args.thread_id) : undefined,
          from: args.from !== undefined ? String(args.from) : undefined,
        });
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async function handleRequest(req) {
    if (req.id === undefined) return; // Notification
    try {
      if (req.method === "initialize") {
        const protocolVersion =
          typeof req.params?.protocolVersion === "string"
            ? req.params.protocolVersion
            : "2025-03-26";
        writeResponse({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "agent-inbox", version: "0.1.0" },
          },
        });
        return;
      }

      if (req.method === "ping") {
        writeResponse({ jsonrpc: "2.0", id: req.id, result: {} });
        return;
      }

      if (req.method === "tools/list") {
        writeResponse({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } });
        return;
      }

      if (req.method === "tools/call") {
        const toolName = String(req.params?.name ?? "");
        const toolArgs = req.params?.arguments ?? {};
        try {
          const result = await handleToolCall(toolName, toolArgs);
          writeResponse({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            },
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          writeResponse({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              isError: true,
              content: [{ type: "text", text: message }],
            },
          });
        }
        return;
      }

      writeResponse({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeResponse({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32603, message },
      });
    }
  }

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line || line.startsWith("Content-Length:") || line.startsWith("Content-Type:")) {
        continue;
      }
      try {
        const req = JSON.parse(line);
        void handleRequest(req);
      } catch {
        // Ignore malformed/non-JSON header lines
      }
    }
  });

  process.stdin.on("end", () => {
    db.close();
    process.exit(0);
  });
}
