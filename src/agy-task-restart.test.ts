import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { AgyBridge, STDIO_MCP_SESSION_ID, deriveSessionUuid } from "./agy-bridge.js";
import { executeManageTask, type SessionTaskContext } from "./agy-command-runner.js";
import type { AgyBridgeConfig } from "./config.js";
import type { LoggingConfig } from "./logger.js";

const logging: LoggingConfig = {
  level: "error",
  format: "json",
  requests: false,
  assets: false,
  toolCalls: false,
  shellCommands: false,
  trustProxy: false,
};

function bridgeConfig(root: string, holdMs: number): AgyBridgeConfig {
  return {
    bin: "/nonexistent/agy",
    workspace: join(root, "workspace"),
    agyHome: join(root, "agy-home"),
    modelId: "unused",
    wireProtocol: "genai",
    holdMs,
    callTimeoutMs: 10_000,
    maxTurnsPerSession: 80,
    sessionIdleTtlMs: 600_000,
    exposedTools: ["read_file", "write_file", "edit_file", "run_command", "manage_task"],
    toolHints: "standard",
  };
}

test("deriveSessionUuid is stable for the stdio session and fresh otherwise", () => {
  assert.equal(deriveSessionUuid(STDIO_MCP_SESSION_ID), deriveSessionUuid(STDIO_MCP_SESSION_ID));
  assert.notEqual(deriveSessionUuid("web-session"), deriveSessionUuid("web-session"));
});

test("manage_task reads a previous process sidecar when the pid is gone", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemini-workspace-sidecar-"));
  try {
    const sessionUuid = deriveSessionUuid(STDIO_MCP_SESSION_ID);
    const tasksDir = join(root, "brain", sessionUuid, ".system_generated", "tasks");
    await mkdir(tasksDir, { recursive: true });
    const logPath = join(tasksDir, "task-2.log");
    await writeFile(logPath, "still running when the server died\n");
    const taskId = `${sessionUuid}/task-2`;
    await writeFile(join(tasksDir, "task-2.json"), JSON.stringify({
      taskId,
      stepIndex: 2,
      commandLine: "sleep 30",
      toolSummary: "sleep",
      isDaemon: false,
      startTimeIsoUtc: "2026-12-07T00:00:00Z",
      status: "RUNNING",
      exitCode: 0,
      logPath,
      logUri: pathToFileURL(logPath).href,
    }));

    const ctx: SessionTaskContext = {
      sessionUuid,
      stateRoot: root,
      workspace: root,
      nextStepIndex: () => 6,
      currentStepCount: () => 8,
      tasksByStep: new Map(),
      pushNotice() {},
      markNoticeDelivered() {},
    };

    const status = await executeManageTask(ctx, { Action: "status", TaskId: taskId }, 0);
    assert.match(status.text, /EXITED \(process no longer alive\)/);
    assert.match(status.text, /stdio server was restarted/);
    assert.match(status.text, /still running when the server died/);

    await assert.rejects(
      () => executeManageTask(ctx, { Action: "send_input", TaskId: taskId, Input: "hi\n" }, 0),
      /send_input[\s\S]*restarted/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a new stdio bridge can status and kill a command started by the previous bridge", async () => {
  const root = await mkdtemp(join(tmpdir(), "gemini-workspace-restart-"));
  const first = new AgyBridge(bridgeConfig(root, 400), logging);
  let second: AgyBridge | undefined;
  let shellPid = 0;
  try {
    await mkdir(join(root, "workspace"), { recursive: true });
    await first.start();
    const started = await first.callTool(STDIO_MCP_SESSION_ID, "run_command", {
      CommandLine: "sleep 30",
      toolSummary: "sleep",
      WaitMsBeforeAsync: 1_000,
    });
    const text = started.content.map((block) => ("text" in block ? block.text : "")).join("\n");
    const taskId = /task id: (\S+)/.exec(text)?.[1];
    assert.ok(taskId, text);

    const sessionUuid = taskId.slice(0, taskId.indexOf("/"));
    const step = /task-(\d+)$/.exec(taskId)?.[1];
    assert.ok(step);
    const sidecarPath = join(
      root,
      "agy-home",
      "brain",
      sessionUuid,
      ".system_generated",
      "tasks",
      `task-${step}.json`,
    );
    const deadline = Date.now() + 3_000;
    let sidecar: { shellPid?: number } = {};
    while (Date.now() < deadline) {
      try {
        sidecar = JSON.parse(await readFile(sidecarPath, "utf8")) as { shellPid?: number };
        if (sidecar.shellPid) break;
      } catch {
        // Sidecar is written when the command is backgrounded; the pid may follow.
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(sidecar.shellPid, "background command did not record a shell pid");
    shellPid = sidecar.shellPid;

    second = new AgyBridge(bridgeConfig(root, 400), logging);
    await second.start();
    const status = await second.callTool(STDIO_MCP_SESSION_ID, "manage_task", {
      Action: "status",
      TaskId: taskId,
    });
    const statusText = status.content.map((block) => ("text" in block ? block.text : "")).join("\n");
    assert.match(statusText, /Status: RUNNING/);
    assert.match(statusText, /restored from disk/);

    const killed = await second.callTool(STDIO_MCP_SESSION_ID, "manage_task", {
      Action: "kill",
      TaskId: taskId,
    });
    const killedText = killed.content.map((block) => ("text" in block ? block.text : "")).join("\n");
    assert.match(killedText, /cancelled \(restored from disk\)/);
    shellPid = 0;
  } finally {
    if (shellPid > 0) {
      try {
        process.kill(-shellPid, "SIGKILL");
      } catch {
        try {
          process.kill(shellPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
    await first.close();
    await second?.close();
    await rm(root, { recursive: true, force: true });
  }
});
