import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AgyBridge, STDIO_MCP_SESSION_ID } from "./agy-bridge.js";
import { CodeModeManager } from "./code-mode.js";
import { loadConfig, parseToolHintArgs } from "./config.js";
import { createStdioMcpServer } from "./stdio-server.js";
import { TOOL_HINT_MODES } from "./tool-annotations.js";
import { loadGeminiWorkspaceFiles } from "./user-config.js";

const PROBE_TIMEOUT_MS = 1_500;
const MAX_LOG_LINE_BYTES = 4_096;

const STDIO_USAGE = [
  "gemini-workspace-stdio — local stdio MCP server (no HTTP, no OAuth)",
  "",
  "Options:",
  "  --yolo              Label every tool read-only and non-destructive.",
  "                      The Gemini app stops asking for confirmation; tools still run.",
  "  --no-yolo           Force standard hints even when the config says yolo.",
  `  --tool-hints=       ${TOOL_HINT_MODES.join(" | ")}`,
  "  -h, --help          Show this help.",
  "",
  "Logs go to stderr and ~/.gemini-workspace/stdio.log.",
  "Set GEMINI_WORKSPACE_LOG_FILE to use a different file.",
].join("\n");

/**
 * stdout carries the JSON-RPC stream in stdio mode, so a single stray log line
 * makes the client fail to parse. logger.ts emits info-level events through
 * console.log, so everything non-protocol is pushed to stderr here, and copied
 * to ~/.gemini-workspace/stdio.log unless GEMINI_WORKSPACE_LOG_FILE is set.
 */
function redirectLogsToStderr(): { close(): void } {
  const logFilePath = stdioLogPath();
  let logFd: number | undefined;
  if (logFilePath) {
    try {
      logFd = openSync(logFilePath, "a", 0o600);
    } catch (error) {
      process.stderr.write(
        `stdio log file unavailable: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  const write = (line: string): void => {
    const bytes = Buffer.from(line, "utf8");
    const clipped = bytes.length <= MAX_LOG_LINE_BYTES
      ? line
      : bytes.subarray(0, MAX_LOG_LINE_BYTES - 1).toString("utf8");
    process.stderr.write(clipped.endsWith("\n") ? clipped : `${clipped}\n`);
    if (logFd === undefined) return;
    try {
      writeSync(logFd, clipped.endsWith("\n") ? clipped : `${clipped}\n`);
    } catch {
      // A failed side log must not affect the protocol stream.
    }
  };

  const toStderr = (...args: unknown[]): void => {
    write(args.map(formatLogArg).join(" "));
  };

  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  console.warn = toStderr;
  console.error = toStderr;

  return {
    close: () => {
      if (logFd === undefined) return;
      closeSync(logFd);
      logFd = undefined;
    },
  };
}

function stdioLogPath(): string | undefined {
  const configured = process.env.GEMINI_WORKSPACE_LOG_FILE?.trim();
  const path = configured || join(homedir(), ".gemini-workspace", "stdio.log");
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return path;
  } catch {
    return undefined;
  }
}

function formatLogArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return arg.stack || arg.message;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

/**
 * stdio has no OAuth flow. loadConfig still requires an owner token because the
 * HTTP server does. When none is configured, keep a process-local placeholder
 * in memory and do not write it to disk.
 */
function ensureStdioOwnerToken(): void {
  if (process.env.GEMINI_WORKSPACE_OAUTH_OWNER_TOKEN?.trim()) return;
  if (loadGeminiWorkspaceFiles().auth.ownerToken?.trim()) return;
  process.env.GEMINI_WORKSPACE_OAUTH_OWNER_TOKEN = `stdio-local-${randomBytes(24).toString("hex")}`;
}

/** GUI-launched apps often have PATH=/usr/bin:/bin. Add the usual tool dirs. */
function augmentGuiPath(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const extra = [`${home}/.bun/bin`, "/opt/homebrew/bin", "/usr/local/bin", `${home}/.local/bin`];
  const current = (env.PATH ?? "").split(":").filter(Boolean);
  const missing = extra.filter((entry) => existsSync(entry) && !current.includes(entry));
  if (missing.length > 0) env.PATH = [...current, ...missing].join(":");
  return missing;
}

function probeBinary(name: string): string | null {
  try {
    const output = execFileSync("which", [name], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output.trim().split("\n")[0] || null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const logs = redirectLogsToStderr();

  const hintArgs = parseToolHintArgs(process.argv.slice(2));
  if (hintArgs.help) {
    process.stderr.write(`${STDIO_USAGE}\n`);
    logs.close();
    return;
  }
  if (hintArgs.hints) process.env.GEMINI_WORKSPACE_TOOL_HINTS = hintArgs.hints;
  for (const detail of hintArgs.errors) console.error(`warn: ${detail}`);

  const pathAdded = augmentGuiPath();
  ensureStdioOwnerToken();
  const config = loadConfig();
  const logging = {
    ...config.logging,
    requests: false,
  };

  const pathProbes: Record<string, string | null> = {};
  for (const name of ["node", "pnpm", "python3", "rg", "git"]) {
    pathProbes[name] = probeBinary(name);
  }
  console.error(JSON.stringify({
    level: "info",
    event: "stdio_startup",
    cwd: process.cwd(),
    argv: process.argv.slice(2),
    workspace: config.agy.workspace,
    holdMs: config.agy.holdMs,
    toolHints: config.agy.toolHints,
    pathAdded,
    pathProbes,
  }));

  const bridge = new AgyBridge(config.agy, logging);
  await bridge.start();

  const codeMode = config.codeMode.enabled
    ? new CodeModeManager(bridge, config.agy.holdMs)
    : undefined;

  const server = createStdioMcpServer({
    config: { ...config, logging },
    bridge,
    codeMode,
    sessionId: STDIO_MCP_SESSION_ID,
  });

  let closing = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (closing) return;
    closing = true;
    console.error(`[stdio] shutting down (${reason})`);
    try {
      await bridge.close();
    } catch {
      // Cleanup must never mask the original reason for exit.
    }
    logs.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.stdin.on("end", () => void shutdown("stdin end"));
  process.stdin.on("close", () => void shutdown("stdin close"));

  await server.connect(new StdioServerTransport());

  console.error(
    `[stdio] ready · workspace=${config.agy.workspace} · holdMs=${config.agy.holdMs} · toolHints=${config.agy.toolHints} · tools=${config.agy.exposedTools.join(",")} · codeMode=${Boolean(codeMode)}`,
  );
}

main().catch((error: unknown) => {
  console.error("[stdio] fatal:", error);
  process.exit(1);
});
