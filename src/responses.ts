import { OmniRouteRequestError } from "./requestError";
import type {
  ChatMessage,
  ChatRequest,
  ChatTool,
  OmniRouteModel,
  StreamEvent,
  StreamUsage,
} from "./types";

export interface ResponsesTool {
  type: "function";
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
}

export type ResponsesContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string };

export type ResponsesInputItem =
  | { role: "user" | "assistant"; content: string | ResponsesContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

export interface ResponsesRequest {
  model: string;
  input: ResponsesInputItem[];
  stream: true;
  instructions?: string;
  tools?: ResponsesTool[];
  tool_choice?: "auto" | "required";
  reasoning?: { effort: string };
  temperature?: number;
  max_output_tokens?: number;
  top_p?: number;
  text?: { format: Record<string, unknown> };
}

interface ResponseFunctionCall {
  itemId: string;
  outputIndex?: number;
  callId: string;
  name: string;
  args: string;
}

interface ResponseParser {
  calls: Map<string, ResponseFunctionCall>;
  sawToolCall: boolean;
  finished: boolean;
}

interface ResponseEvent {
  type?: string;
  item_id?: unknown;
  output_index?: unknown;
  delta?: unknown;
  arguments?: unknown;
  code?: unknown;
  message?: unknown;
  item?: { id?: unknown; type?: string; call_id?: unknown; name?: unknown };
  response?: {
    status?: unknown;
    incomplete_details?: { reason?: unknown };
    error?: { code?: unknown; message?: unknown };
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      total_tokens?: unknown;
      input_tokens_details?: { cached_tokens?: unknown };
    };
  };
  error?: { message?: unknown };
}

/** Only an endpoint list that explicitly and exclusively says `responses`
 * selects the Responses protocol. A model name is never evidence. */
export function usesResponsesProtocol(model: Pick<OmniRouteModel, "supported_endpoints">): boolean {
  const endpoints = model.supported_endpoints;
  return (
    Array.isArray(endpoints) &&
    endpoints.length > 0 &&
    endpoints.every((endpoint) => typeof endpoint === "string" && endpoint.trim().toLowerCase() === "responses")
  );
}

export function createResponseParser(): ResponseParser {
  return { calls: new Map(), sawToolCall: false, finished: false };
}

export function toResponsesTools(tools: readonly ChatTool[] | undefined): ResponsesTool[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    type: "function",
    name: tool.function.name,
    ...(tool.function.description === undefined ? {} : { description: tool.function.description }),
    parameters: tool.function.parameters ?? { type: "object", properties: {} },
  }));
}

export function toResponsesInput(messages: readonly ChatMessage[]): ResponsesInputItem[] {
  const input: ResponsesInputItem[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      if (!message.tool_call_id) continue;
      input.push({
        type: "function_call_output",
        call_id: message.tool_call_id,
        output: typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""),
      });
      continue;
    }
    for (const call of message.tool_calls ?? []) {
      input.push({
        type: "function_call",
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      });
    }
    if (message.content !== null) {
      const content = toResponsesContent(message.content);
      if (content !== undefined) input.push({ role: message.role, content });
    }
  }
  return input;
}

function toResponsesContent(content: ChatMessage["content"]): string | ResponsesContentPart[] | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: ResponsesContentPart[] = [];
  for (const part of content) {
    if (part.type === "text") parts.push({ type: "input_text", text: part.text });
    else parts.push({ type: "input_image", image_url: part.image_url.url });
  }
  return parts.length > 0 ? parts : undefined;
}

function toResponsesFormat(format: NonNullable<ChatRequest["response_format"]>): Record<string, unknown> {
  const nested = format.json_schema;
  if (format.type !== "json_schema" || typeof nested !== "object" || nested === null || Array.isArray(nested)) {
    return { ...format };
  }
  const schema = nested as { name?: unknown; schema?: unknown; strict?: unknown };
  return {
    type: "json_schema",
    ...(typeof schema.name === "string" ? { name: schema.name } : {}),
    ...(typeof schema.schema === "object" && schema.schema !== null ? { schema: schema.schema } : {}),
    ...(typeof schema.strict === "boolean" ? { strict: schema.strict } : {}),
  };
}

export function toResponsesRequest(request: ChatRequest): ResponsesRequest {
  const instructions = request.messages
    .filter((message) => message.role === "system" && typeof message.content === "string")
    .map((message) => message.content as string)
    .join("\n");
  const tools = toResponsesTools(request.tools);
  return {
    model: request.model,
    ...(instructions ? { instructions } : {}),
    input: toResponsesInput(request.messages),
    stream: true,
    ...(tools ? { tools } : {}),
    ...(request.tool_choice ? { tool_choice: request.tool_choice } : {}),
    ...(request.reasoning_effort ? { reasoning: { effort: request.reasoning_effort } } : {}),
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.max_tokens === undefined ? {} : { max_output_tokens: request.max_tokens }),
    ...(request.top_p === undefined ? {} : { top_p: request.top_p }),
    ...(request.response_format ? { text: { format: toResponsesFormat(request.response_format) } } : {}),
  };
}

/** Convert one Responses SSE payload into the editor events already used by
 * the Chat Completions parser. `parser` belongs to one stream attempt. */
export function* responseEvents(payload: string, parser: ResponseParser): Generator<StreamEvent> {
  let event: ResponseEvent;
  try {
    event = JSON.parse(payload) as ResponseEvent;
  } catch {
    return;
  }
  if (event === null || typeof event !== "object") return;
  if (event.type === "error") throw responseFailure(event.message, event.code, event.error?.message);
  if (event.type === "response.failed") {
    throw responseFailure(event.response?.error?.message, event.response?.error?.code);
  }
  if (
    (event.type === "response.output_text.delta" || event.type === "response.reasoning_summary_text.delta") &&
    typeof event.delta === "string" &&
    event.delta.length > 0
  ) {
    yield { kind: event.type === "response.output_text.delta" ? "text" : "thinking", text: event.delta };
  }
  if (event.type === "response.output_item.added" && event.item?.type === "function_call") {
    const itemId = typeof event.item.id === "string" ? event.item.id : "";
    const callId = typeof event.item.call_id === "string" ? event.item.call_id : "";
    const name = typeof event.item.name === "string" ? event.item.name : "";
    if (itemId && callId && name) {
      const outputIndex = typeof event.output_index === "number" ? event.output_index : undefined;
      parser.calls.set(itemId, { itemId, outputIndex, callId, name, args: "" });
    }
  }
  const target = callForEvent(parser, event);
  if (event.type === "response.function_call_arguments.delta" && target && typeof event.delta === "string") {
    target.args += event.delta;
  }
  if (event.type === "response.function_call_arguments.done" && target) {
    if (typeof event.arguments === "string") target.args = event.arguments;
    parser.calls.delete(target.itemId);
    parser.sawToolCall = true;
    yield { kind: "toolCall", id: target.callId, name: target.name, args: target.args.trim() ? target.args : "{}" };
  }
  if (event.type === "response.completed" || event.type === "response.incomplete") {
    if (event.type === "response.completed" && event.response?.status === "failed") {
      throw responseFailure(event.response.error?.message, event.response.error?.code);
    }
    const usage = normalizeUsage(event.response?.usage);
    if (usage) yield { kind: "usage", usage };
    for (const call of parser.calls.values()) {
      yield { kind: "toolCall", id: call.callId, name: call.name, args: call.args, ...(call.args.trim() ? {} : { cutOff: true as const }) };
    }
    const pending = parser.calls.size > 0;
    parser.calls.clear();
    parser.finished = true;
    yield { kind: "finish", reason: finishReason(event, parser.sawToolCall || pending) };
  }
}

/** A Responses stream that closes before any terminal event is incomplete.
 * A tool call left open is cut off; a text-only stream simply ends. */
export function unfinishedResponse(parser: ResponseParser): StreamEvent[] {
  if (parser.finished) return [];
  const events: StreamEvent[] = [];
  for (const call of parser.calls.values()) {
    events.push({ kind: "toolCall", id: call.callId, name: call.name, args: call.args, cutOff: true });
  }
  if (events.length > 0 || parser.sawToolCall) events.push({ kind: "finish", reason: "length" });
  parser.calls.clear();
  parser.finished = true;
  return events;
}

function callForEvent(parser: ResponseParser, event: ResponseEvent): ResponseFunctionCall | undefined {
  if (typeof event.item_id === "string") return parser.calls.get(event.item_id);
  if (typeof event.output_index === "number") {
    const open = [...parser.calls.values()];
    const recorded = open.filter((call) => call.outputIndex === event.output_index);
    if (recorded.length === 1) return recorded[0];
    // A gateway that numbered the arguments but not the opening event still
    // has exactly one open call. More than one would be a guess.
    const unnumbered = open.filter((call) => call.outputIndex === undefined);
    return open.length === 1 && unnumbered.length === 1 ? unnumbered[0] : undefined;
  }
  return parser.calls.size === 1 ? parser.calls.values().next().value : undefined;
}

function responseFailure(message: unknown, code: unknown, fallback?: unknown): OmniRouteRequestError {
  const text = [message, fallback].find((value) => typeof value === "string" && value.trim()) ?? "Responses request failed";
  const status = code === "rate_limit_exceeded" ? 429 : code === "server_error" ? 500 : undefined;
  return new OmniRouteRequestError(String(text).slice(0, 200), status === undefined ? {} : { status });
}

function normalizeUsage(usage: NonNullable<ResponseEvent["response"]>["usage"]): StreamUsage | undefined {
  if (!usage) return undefined;
  const input = finite(usage.input_tokens);
  const output = finite(usage.output_tokens);
  const total = finite(usage.total_tokens) ?? (input !== undefined && output !== undefined ? input + output : undefined);
  const cached = finite(usage.input_tokens_details?.cached_tokens);
  if (input === undefined && output === undefined && total === undefined) return undefined;
  return {
    ...(input === undefined ? {} : { prompt_tokens: input }),
    ...(output === undefined ? {} : { completion_tokens: output }),
    ...(total === undefined ? {} : { total_tokens: total }),
    ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
  };
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finishReason(event: ResponseEvent, hasToolCall: boolean): string {
  const reason = event.response?.incomplete_details?.reason;
  if (event.type === "response.incomplete") return reason === "content_filter" ? "content_filter" : "length";
  return hasToolCall ? "tool_calls" : "stop";
}
