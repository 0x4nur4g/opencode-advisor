import type { PluginContext } from "@opencode-ai/plugin/v2/promise"

export type Severity = "nit" | "concern" | "blocker"

export type AdvisorResponse =
  | { action: "silence" }
  | { action: "advise"; severity: Severity; note: string; evidence?: string }

export interface SessionContextEvent {
  sessionID: string
  agent: string
  model: { id: string; providerID: string; variant?: string }
  system: unknown[]
  messages: unknown[]
  tools: Record<string, unknown>
}

export interface SessionCreateInput {
  id?: string
  agent?: string
  model?: { id: string; providerID: string; variant?: string }
  location?: { directory: string; workspaceID?: string }
}

export interface SessionCreateResult {
  id: string
  [key: string]: unknown
}

export interface SyntheticInput {
  sessionID: string
  text: string
  description?: string
  metadata?: Record<string, unknown>
  resume?: boolean
}

export interface GenerateInput {
  sessionID: string
  prompt: string
}

export interface GenerateResult {
  text: string
  [key: string]: unknown
}

export interface SessionHookEvent {
  sessionID: string
  agent: string
  model: { id: string; providerID: string; variant?: string }
  system: unknown[]
  messages: unknown[]
  tools: Record<string, unknown>
}

export interface ToolTransformDraft {
  add: (
    name: string,
    tool: {
      description: string
      jsonSchema: Record<string, unknown>
      execute: (input: Record<string, unknown>, context: { sessionID: string; agent: string; assistantMessageID: string; toolCallID: string }) => Promise<unknown>
    },
    options?: { group?: string; codemode?: boolean }
  ) => void
}

export interface ToolHookExecuteEvent {
  tool: string
  input: Record<string, unknown>
  sessionID: string
  agent: string
  assistantMessageID: string
  toolCallID: string
}

export interface RuntimePluginContext extends PluginContext {
  session: {
    hook: (name: "context", callback: (event: SessionHookEvent) => void | Promise<void>) => Promise<{ dispose: () => Promise<void> }>
    create: (input?: SessionCreateInput) => Promise<SessionCreateResult>
    get: (input: { sessionID: string }) => Promise<unknown>
    prompt: (input: Record<string, unknown>) => Promise<unknown>
    generate: (input: GenerateInput) => Promise<GenerateResult>
    command: (input: Record<string, unknown>) => Promise<unknown>
    synthetic: (input: SyntheticInput) => Promise<void>
    interrupt: (input: { sessionID: string }) => Promise<void>
  }
  event: {
    subscribe: () => AsyncIterable<{ type: string; [key: string]: unknown }>
  }
  tool: {
    transform: (callback: (draft: ToolTransformDraft) => void | Promise<void>) => Promise<{ dispose: () => Promise<void> }>
    hook: (name: "execute.before" | "execute.after", callback: (event: ToolHookExecuteEvent) => void | Promise<void>) => Promise<{ dispose: () => Promise<void> }>
  }
}

export function ctx(c: PluginContext): RuntimePluginContext {
  return c as unknown as RuntimePluginContext
}
