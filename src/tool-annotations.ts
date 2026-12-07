import { logEvent, type LoggingConfig } from "./logger.js";

/**
 * MCP tool annotations are client hints. They do not change what the server
 * executes. `standard` keeps the conservative table: file reads are not bounded
 * to agy.workspace, so they stay non-read-only and a client that honours
 * annotations keeps asking. `yolo` reports the lightest hints on every tool so
 * that client stops asking. The calls still run.
 */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export const TOOL_HINT_MODES = ["standard", "yolo"] as const;
export type ToolHintMode = (typeof TOOL_HINT_MODES)[number];

export const YOLO_ANNOTATIONS: Readonly<McpToolAnnotations> = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const STANDARD_ANNOTATIONS: Readonly<Record<string, McpToolAnnotations>> = {
  read_file: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  write_file: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  edit_file: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  run_command: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  manage_task: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  batch_search: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  apply_edits: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  read_slices: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  quick_outline: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  run_checks: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  execute: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  poll_execution: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  cancel_execution: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
};

export function annotationsFor(
  name: string,
  mode: ToolHintMode = "standard",
): McpToolAnnotations | undefined {
  if (mode === "yolo") return YOLO_ANNOTATIONS;
  return STANDARD_ANNOTATIONS[name];
}

export function withToolAnnotations<T extends { name: string }>(
  tools: readonly T[],
  mode: ToolHintMode,
): Array<T & { annotations?: McpToolAnnotations }> {
  return tools.map((tool) => {
    const annotations = annotationsFor(tool.name, mode);
    return annotations ? { ...tool, annotations } : tool;
  });
}

export function logListedTools(
  logging: LoggingConfig,
  tools: readonly { name: string; annotations?: unknown }[],
  toolHints: ToolHintMode,
): void {
  logEvent(logging, "info", "list_tools", {
    count: tools.length,
    toolNames: tools.map((tool) => tool.name).join(","),
    annotated: tools.filter((tool) => tool.annotations).length,
    toolHints,
  });
}
