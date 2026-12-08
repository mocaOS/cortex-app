/**
 * Structural contracts for the Pi extension surface.
 *
 * These interfaces mirror the verified `@earendil-works/pi-coding-agent`
 * extension declarations closely enough that this package compiles and runs
 * with zero runtime or build-time coupling to Pi's host bundle. Pi supplies its
 * own copy of the module at load time; a plain object passed to
 * `DefaultResourceLoader({ extensionFactories: [createCortexExtension()] })`
 * satisfies `ExtensionFactory` structurally.
 */

/** JSON Schema accepted by Pi tool parameters and output declarations. */
export interface JsonSchema {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: Array<string | number | boolean>;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean | JsonSchema;
  [key: string]: unknown;
}

export type ToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolNamespace {
  name: string;
  aliases?: string[];
  description?: string;
  instructions?: string;
}

export interface ToolTextContent {
  type: "text";
  text: string;
}

export interface ToolImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type ToolContent = ToolTextContent | ToolImageContent;

/**
 * Result returned from a custom tool. Every result carries model-facing
 * `content` plus a `details` value for rendering and session state.
 */
export interface AgentToolResult<Details = unknown> {
  content: ToolContent[];
  details: Details;
  isError?: boolean;
  terminate?: boolean;
}

/** Minimal execution context; Pi supplies the full context object. */
export interface ExtensionContext {
  cwd?: string;
  [key: string]: unknown;
}

export interface AgentMessageLike {
  role?: string;
  content?: string | Array<{ type?: string; text?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

/** A custom tool definition registered with `pi.registerTool()`. */
export interface ToolDefinition<
  Params extends Record<string, unknown> = Record<string, unknown>,
  Details = unknown,
> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: JsonSchema;
  outputSchema?: JsonSchema;
  exposure?: ToolExposure;
  namespace?: ToolNamespace;
  annotations?: ToolAnnotations;
  defaultActive?: boolean;
  executionMode?: "sequential" | "parallel";
  execute(
    toolCallId: string,
    params: Params,
    signal: AbortSignal | undefined,
    onUpdate: ((result: AgentToolResult<Details>) => void) | undefined,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<Details>>;
}

export type SessionStartReason = "startup" | "reload" | "new" | "resume" | "fork";
export type SessionShutdownReason = "quit" | "reload" | "new" | "resume" | "fork";

export interface SessionStartEvent {
  reason: SessionStartReason;
  previousSessionFile?: string;
}

export interface BeforeAgentStartEvent {
  messageType: "user" | "custom";
  prompt?: string;
  images?: unknown[];
  message?: AgentMessageLike;
  systemPrompt: string;
  systemPromptOptions?: Record<string, unknown>;
}

export interface CortexContextMessage {
  customType: string;
  content: string;
  display?: boolean;
  details?: unknown;
}

export interface BeforeAgentStartResult {
  message?: CortexContextMessage;
  systemPrompt?: string;
}

export interface TurnEndEvent {
  turnIndex: number;
  message: AgentMessageLike;
  toolResults: readonly unknown[];
  entries: readonly unknown[];
  outcome: string;
}

export interface SessionBeforeCompactEvent {
  preparation: {
    firstKeptEntryId?: string;
    tokensBefore?: number;
    [key: string]: unknown;
  };
  branchEntries: readonly unknown[];
  customInstructions?: string;
  reason: "manual" | "threshold" | "overflow";
  willRetry: boolean;
  signal?: AbortSignal;
}

export interface SessionCompactionResult {
  compaction: {
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    usage?: unknown;
  };
}

export type SessionBeforeCompactResult = { cancel: true } | SessionCompactionResult;

export interface SessionShutdownEvent {
  reason: SessionShutdownReason;
  targetSessionFile?: string;
}

/** Events this extension subscribes to. */
export interface CortexPiEventMap {
  session_start: SessionStartEvent;
  before_agent_start: BeforeAgentStartEvent;
  turn_end: TurnEndEvent;
  session_before_compact: SessionBeforeCompactEvent;
  session_shutdown: SessionShutdownEvent;
}

export type ExtensionEventHandler<Event = unknown> = (
  event: Event,
  ctx: ExtensionContext,
) => unknown;

export type ExtensionOn = <K extends keyof CortexPiEventMap>(
  event: K,
  handler: (event: CortexPiEventMap[K], ctx: ExtensionContext) => unknown,
) => () => void;

/** The subset of Pi's `ExtensionAPI` this package depends on. */
export interface ExtensionAPI {
  on: ExtensionOn;
  registerTool(definition: ToolDefinition): void;
  registerMcpServer?(name: string, config: McpServerEntry): void;
}

/** A Pi extension factory, as accepted by `DefaultResourceLoader`. */
export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;

export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";

export interface McpOAuthOptions {
  clientId?: string;
  clientSecret?: string;
  clientName?: string;
  callbackPort?: number;
  callbackUrl?: string;
  scope?: string;
  authServerMetadataUrl?: string;
  clientRegistration?: "auto" | "dcr" | "cimd";
}

/** One `mcpServers` entry, shared by `.pi/mcp.json` and `pi.registerMcpServer()`. */
export interface McpServerEntry {
  type?: "stdio" | "http" | "streamable-http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthOptions | boolean;
  auth?: { provider: string };
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
  description?: string;
  enabled?: boolean;
  timeout?: number;
  protocol?: "auto" | "2026-07-28";
}

export interface CortexPiMcpConfig {
  mcpServers: Record<string, McpServerEntry>;
}
