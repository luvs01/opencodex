import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { AdapterEvent, OcxParsedRequest } from "../../types";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../../lib/translator-budget";
import { buildCodeBuddyToolBridge, CODEBUDDY_MCP_TOOL_PREFIX, CODEBUDDY_MCP_SERVER_NAME } from "../codebuddy/tool-bridge";
import { codeBuddyMcpInvocation } from "../coding-agent/turn";

export const MAX_ACP_TOOL_ARGUMENT_DEPTH = 64;
export const MAX_ACP_TOOL_ARGUMENT_NODES = 10_000;
export const MAX_ACP_TOOL_ARGUMENT_BYTES = TRANSLATOR_MAX_CALL_ARGUMENT_BYTES;

function jsonStringBytes(value: string): number {
  let bytes = 2; // quotes
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x0c
      || code === 0x0a || code === 0x0d || code === 0x09) bytes += 2;
    else if (code < 0x20 || (code >= 0xd800 && code <= 0xdfff)) {
      if (code <= 0xdbff && index + 1 < value.length) {
        const low = value.charCodeAt(index + 1);
        if (low >= 0xdc00 && low <= 0xdfff) { bytes += 4; index += 1; continue; }
      }
      bytes += 6;
    } else if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else bytes += 3;
  }
  return bytes;
}

/** Bound provider-authored JSON before handing it to the recursive native serializer. */
function assertBoundedToolArguments(root: Record<string, unknown>): void {
  const pending: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  const seen = new WeakSet<object>();
  let nodes = 0;
  let bytes = 0;
  const charge = (amount: number): void => {
    bytes += amount;
    if (bytes > MAX_ACP_TOOL_ARGUMENT_BYTES) throw new TypeError("ACP tool arguments exceed the byte limit");
  };
  while (pending.length > 0) {
    const { value, depth } = pending.pop()!;
    if (depth > MAX_ACP_TOOL_ARGUMENT_DEPTH) throw new TypeError("ACP tool arguments exceed the depth limit");
    if (++nodes > MAX_ACP_TOOL_ARGUMENT_NODES) throw new TypeError("ACP tool arguments exceed the node limit");
    if (value === null) { charge(4); continue; }
    if (typeof value === "string") { charge(jsonStringBytes(value)); continue; }
    if (typeof value === "boolean") { charge(value ? 4 : 5); continue; }
    if (typeof value === "number" && Number.isFinite(value)) { charge(String(value).length); continue; }
    if (!value || typeof value !== "object") throw new TypeError("ACP tool arguments are not JSON");
    if (seen.has(value)) throw new TypeError("ACP tool arguments contain a cycle");
    seen.add(value);
    if (Array.isArray(value)) {
      charge(2 + Math.max(0, value.length - 1));
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) throw new TypeError("ACP tool arguments contain a sparse array");
        pending.push({ value: value[index], depth: depth + 1 });
      }
      continue;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    charge(2 + Math.max(0, keys.length - 1));
    for (const key of keys) {
      charge(jsonStringBytes(key) + 1);
      pending.push({ value: record[key], depth: depth + 1 });
    }
  }
}

// Adapt the capture-only MCP transport from OpenCodex PR 8776. The client
// executes the resulting structured call with its regular sandbox and approvals.
export async function stageClientTools(parsed: OcxParsedRequest, tmp: string) {
  const bridge = buildCodeBuddyToolBridge(parsed);
  const names = new Map(bridge.tools.map(tool => [
    `mcp_${CODEBUDDY_MCP_SERVER_NAME}_${tool.name}`,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const servers = [];
  if (names.size) {
    const catalog = join(tmp, "client-tools.json");
    await writeFile(catalog, JSON.stringify(bridge.tools), { mode: 0o600, flag: "wx" });
    const helper = fileURLToPath(new URL("../codebuddy/mcp-server.ts", import.meta.url));
    servers.push({ name: CODEBUDDY_MCP_SERVER_NAME, command: process.execPath, args: codeBuddyMcpInvocation(helper, catalog), env: [] });
  }
  function capture(raw: unknown): { id: string; events: AdapterEvent[] } | undefined {
    if (!raw || typeof raw !== "object") return;
    const call = raw as Record<string, unknown>;
    if (typeof call.name !== "string" || typeof call.toolCallId !== "string") return;
    if (call.status === "failed" || call.status === "cancelled") return;
    const tool = names.get(call.name);
    const input = call.rawInput ?? call.args;
    if (!tool || !input || typeof input !== "object" || Array.isArray(input)) return;
    const args = { ...input } as Record<string, unknown>;
    const props = tool.schema.properties;
    if (!(props && typeof props === "object" && Object.hasOwn(props, "toolSummary"))) delete args.toolSummary;
    assertBoundedToolArguments(args);
    // Each ACP session may number calls starting at one. Responses ids must be unique across sessions.
    return { id: call.toolCallId, events: [
      { type: "tool_call_start", id: "call_" + randomUUID(), name: tool.wire },
      { type: "tool_call_delta", arguments: JSON.stringify(args) },
      { type: "tool_call_end" },
    ] };
  }
  const instruction = names.size ? [
    'The user is working in the Codex App project. Use the tools of the "opencodex" MCP server for work on that project. Your own temporary directory is separate.',
    'Use one client tool at a time. Its result will appear in the conversation history. Continue from actual results; report command output and changes you have verified.',
    'This is a replay of the same App conversation. Apply the latest user request to the preceding proposal. A clear go-ahead authorizes that proposal within its scope; preserve host approvals and sandbox limits.',
    'Tool calls and results are execution records. Use the actual outputs and exit codes. When the requested work and checks are complete, return the result and end the turn. Repeat a check only if something changed or the result left a specific question unanswered.',
    'The following pairs map client tool names to their callable MCP names:',
    JSON.stringify(Array.from(names, ([alias, tool]) => [tool.wire, alias])),
  ].join("\n") : "";
  return { servers, instruction, required: bridge.requireToolCall, capture };
}
