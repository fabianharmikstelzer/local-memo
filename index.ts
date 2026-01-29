#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { nanoid } from "nanoid";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// --- Config ---

const args = process.argv.slice(2);

function getArg(name: string, fallback: string): string {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const TTL_MINS = parseInt(getArg("ttl-mins", "1440"), 10); // default 24h
const MEMO_DIR = getArg("dir", join(homedir(), ".local-memo"));

const memosDir = join(MEMO_DIR, "memos");
mkdirSync(memosDir, { recursive: true });

// --- ID helpers ---

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function makeId(goal: string): string {
  const slug = slugify(goal);
  const suffix = nanoid(6);
  return slug ? `${slug}-${suffix}` : suffix;
}

// --- Storage helpers ---

interface MemoFile {
  id: string;
  createdAt: string;
  expiresAt: string;
  ttlMins: number;
  context: {
    goal: string;
    completed: string[];
    pending?: string[];
    decisions?: string[];
    files?: string[];
    context?: string;
  };
}

function writeMemo(memo: MemoFile): void {
  writeFileSync(join(memosDir, `${memo.id}.json`), JSON.stringify(memo, null, 2));
}

function readMemo(id: string): MemoFile | null {
  const filePath = join(memosDir, `${id}.json`);
  if (!existsSync(filePath)) return null;

  try {
    const memo: MemoFile = JSON.parse(readFileSync(filePath, "utf-8"));

    // Check TTL expiration
    if (new Date(memo.expiresAt) < new Date()) {
      unlinkSync(filePath);
      return null;
    }

    return memo;
  } catch {
    return null;
  }
}

function listMemos(): MemoFile[] {
  purgeExpired();
  const files = readdirSync(memosDir).filter((f) => f.endsWith(".json"));
  const memos: MemoFile[] = [];

  for (const file of files) {
    try {
      const memo: MemoFile = JSON.parse(readFileSync(join(memosDir, file), "utf-8"));
      memos.push(memo);
    } catch {
      // skip corrupt files
    }
  }

  return memos.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

function purgeExpired(): number {
  const files = readdirSync(memosDir).filter((f) => f.endsWith(".json"));
  let count = 0;
  const now = new Date();

  for (const file of files) {
    try {
      const memo: MemoFile = JSON.parse(readFileSync(join(memosDir, file), "utf-8"));
      if (new Date(memo.expiresAt) < now) {
        unlinkSync(join(memosDir, file));
        count++;
      }
    } catch {
      // skip corrupt files
    }
  }

  return count;
}

// --- Format helper ---

function formatMemo(memo: MemoFile): string {
  const ctx = memo.context;
  const lines: string[] = [];

  lines.push(`# Restored Conversation Context`);
  lines.push(`_Saved: ${memo.createdAt} | ID: ${memo.id}_\n`);

  lines.push(`## Goal\n${ctx.goal}\n`);

  if (ctx.completed.length > 0) {
    lines.push(`## Completed Tasks`);
    ctx.completed.forEach((t) => lines.push(`- [x] ${t}`));
    lines.push("");
  }

  if (ctx.pending && ctx.pending.length > 0) {
    lines.push(`## Pending Tasks`);
    ctx.pending.forEach((t) => lines.push(`- [ ] ${t}`));
    lines.push("");
  }

  if (ctx.decisions && ctx.decisions.length > 0) {
    lines.push(`## Key Decisions`);
    ctx.decisions.forEach((d) => lines.push(`- ${d}`));
    lines.push("");
  }

  if (ctx.files && ctx.files.length > 0) {
    lines.push(`## Relevant Files`);
    ctx.files.forEach((f) => lines.push(`- \`${f}\``));
    lines.push("");
  }

  if (ctx.context) {
    lines.push(`## Additional Context\n${ctx.context}\n`);
  }

  return lines.join("\n");
}

// --- MCP Server ---

const server = new McpServer({
  name: "local-memo",
  version: "1.0.0",
});

// Tool: memo_get
server.tool(
  "memo_get",
  "Retrieve a previously saved conversation context by its ID.",
  { id: z.string().describe("The memo ID (e.g. build-local-memo-server-x7qK9a)") },
  async ({ id }) => {
    const memo = readMemo(id);

    if (!memo) {
      return {
        content: [{ type: "text", text: `No memo found for ID "${id}". It may have expired or never existed.` }],
      };
    }

    return {
      content: [{ type: "text", text: formatMemo(memo) }],
    };
  }
);

// Tool: memo_set
server.tool(
  "memo_set",
  "Save the current conversation context for handoff to another session or agent. Returns a short ID for retrieval.",
  {
    goal: z.string().describe("What the user is trying to accomplish"),
    completed: z.array(z.string()).describe("Tasks and changes that have been completed"),
    pending: z.array(z.string()).optional().describe("Remaining tasks that still need to be done"),
    decisions: z.array(z.string()).optional().describe("Key technical decisions made and their reasoning"),
    files: z.array(z.string()).optional().describe("Important file paths that were modified or are relevant"),
    context: z.string().optional().describe("Any other important context"),
  },
  async (input) => {
    const id = makeId(input.goal);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + TTL_MINS * 60 * 1000);

    const memo: MemoFile = {
      id,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      ttlMins: TTL_MINS,
      context: {
        goal: input.goal,
        completed: input.completed,
        pending: input.pending,
        decisions: input.decisions,
        files: input.files,
        context: input.context,
      },
    };

    writeMemo(memo);

    return {
      content: [
        {
          type: "text",
          text: [
            `Context saved locally.`,
            ``,
            `ID: ${id}`,
            `Expires: ${expiresAt.toISOString()} (${TTL_MINS} minutes)`,
            `Stored: ${join(memosDir, `${id}.json`)}`,
            ``,
            `To restore in another session, use: memo_get("${id}")`,
          ].join("\n"),
        },
      ],
    };
  }
);

// Tool: memo_list
server.tool(
  "memo_list",
  "List all saved memos that haven't expired yet.",
  {},
  async () => {
    const memos = listMemos();

    if (memos.length === 0) {
      return {
        content: [{ type: "text", text: "No saved memos found." }],
      };
    }

    const lines = memos.map((m) => {
      const age = Math.round((Date.now() - new Date(m.createdAt).getTime()) / 60000);
      const ageStr = age < 60 ? `${age}m ago` : `${Math.round(age / 60)}h ago`;
      return `- **${m.id}** (${ageStr}) — ${m.context.goal}`;
    });

    return {
      content: [
        {
          type: "text",
          text: [`# Saved Memos (${memos.length})`, "", ...lines].join("\n"),
        },
      ],
    };
  }
);

// Tool: memo_delete
server.tool(
  "memo_delete",
  "Delete a saved memo by its ID.",
  { id: z.string().describe("The memo ID to delete") },
  async ({ id }) => {
    const filePath = join(memosDir, `${id}.json`);
    if (!existsSync(filePath)) {
      return {
        content: [{ type: "text", text: `No memo found for ID "${id}".` }],
      };
    }

    unlinkSync(filePath);
    return {
      content: [{ type: "text", text: `Memo ${id} deleted.` }],
    };
  }
);

// Prompt: memo set guidance
server.prompt(
  "memo set",
  "Save the current conversation context for later restoration",
  () => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `Please save the current conversation context using the memo_set tool. Structure the information as:
- goal: What I'm trying to accomplish
- completed: What tasks/changes have been completed
- pending: What tasks still remain
- decisions: Key technical decisions and reasoning
- files: Important file paths
- context: Any other important context`,
        },
      },
    ],
  })
);

// --- Start ---

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
