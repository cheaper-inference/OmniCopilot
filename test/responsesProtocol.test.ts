import { afterEach, describe, expect, it, vi } from "vitest";
import { OmniRouteClient, OmniRouteRequestError } from "../src/client";
import { OmniRouteChatProvider } from "../src/provider";
import { toResponsesInput, toResponsesRequest, toResponsesTools, usesResponsesProtocol } from "../src/responses";
import type { ChatRequest, StreamEvent } from "../src/types";
import { setMockConfig } from "./vscode.mock";

function fakeContext() {
  const secrets = new Map<string, string>();
  return {
    secrets: {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key),
    },
    globalState: { get: () => undefined, update: async () => undefined },
    workspaceState: { get: () => undefined, update: async () => undefined },
    subscriptions: [] as { dispose(): void }[],
  };
}

const request: ChatRequest = {
  model: "fixture-model",
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "read the file" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a.ts"}' },
        },
      ],
    },
    { role: "tool", content: "file contents", tool_call_id: "call_1" },
  ],
  stream: true,
  stream_options: { include_usage: true },
  tools: [
    {
      type: "function",
      function: { name: "read_file", description: "reads", parameters: { type: "object" } },
    },
  ],
  tool_choice: "required",
  reasoning_effort: "high",
  temperature: 0.2,
  max_tokens: 128,
  top_p: 0.9,
  stop: ["END"],
  seed: 7,
  response_format: { type: "json_object" },
};

describe("Responses request translation", () => {
  it("keeps tools, tool choice, and reasoning effort", () => {
    expect(toResponsesRequest(request)).toEqual({
      model: "fixture-model",
      instructions: "be brief",
      input: [
        { role: "user", content: "read the file" },
        {
          type: "function_call",
          call_id: "call_1",
          name: "read_file",
          arguments: '{"path":"a.ts"}',
        },
        { type: "function_call_output", call_id: "call_1", output: "file contents" },
      ],
      stream: true,
      tools: [
        {
          type: "function",
          name: "read_file",
          description: "reads",
          parameters: { type: "object" },
        },
      ],
      tool_choice: "required",
      reasoning: { effort: "high" },
      temperature: 0.2,
      max_output_tokens: 128,
      top_p: 0.9,
      text: { format: { type: "json_object" } },
    });
    expect(toResponsesTools(request.tools)).toEqual([
      {
        type: "function",
        name: "read_file",
        description: "reads",
        parameters: { type: "object" },
      },
    ]);
    expect(toResponsesInput(request.messages)).toHaveLength(3);
    expect(toResponsesRequest({ ...request, temperature: 0 }).temperature).toBe(0);
    expect(toResponsesRequest(request)).not.toHaveProperty("truncation");
    expect(toResponsesRequest(request)).not.toHaveProperty("stop");
    expect(
      toResponsesRequest({
        ...request,
        response_format: {
          type: "json_schema",
          json_schema: { name: "answer", schema: { type: "object" }, strict: true },
        },
      }).text
    ).toEqual({ format: { type: "json_schema", name: "answer", schema: { type: "object" }, strict: true } });
    expect(
      toResponsesInput([
        {
          role: "user",
          content: [
            { type: "text", text: "see" },
            { type: "image_url", image_url: { url: "data:image/png;base64,qq" } },
          ],
        },
      ])
    ).toEqual([
      {
        role: "user",
        content: [
          { type: "input_text", text: "see" },
          { type: "input_image", image_url: "data:image/png;base64,qq" },
        ],
      },
    ]);
  });
});

function sse(lines: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  );
}

async function collect(events: string[]): Promise<{ urls: string[]; bodies: unknown[]; events: StreamEvent[] }> {
  const urls: string[] = [];
  const bodies: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      urls.push(url);
      bodies.push(JSON.parse(String(init.body)));
      return sse(events);
    })
  );
  const out: StreamEvent[] = [];
  const client = new OmniRouteClient({ baseUrl: "http://x/v1" });
  for await (const event of client.streamChat(request, new AbortController().signal, "responses")) {
    out.push(event);
  }
  return { urls, bodies, events: out };
}

describe("Responses protocol selection", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends an advertised responses model only to /responses", async () => {
    const result = await collect([
      'data: {"type":"response.output_text.delta","delta":"Hel"}',
      'data: {"type":"response.reasoning_summary_text.delta","delta":"think"}',
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"item_2","call_id":"call_2","name":"read_file"}}',
      'data: {"type":"response.function_call_arguments.delta","item_id":"item_2","delta":"{\\"path\\""}',
      'data: {"type":"response.function_call_arguments.done","item_id":"item_2","arguments":"{\\"path\\":\\"a.ts\\"}"}',
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":3,"total_tokens":15}}}',
    ]);
    expect(result.urls).toEqual(["http://x/v1/responses"]);
    expect(result.bodies).toEqual([toResponsesRequest(request)]);
    expect(result.events).toEqual([
      { kind: "text", text: "Hel" },
      { kind: "thinking", text: "think" },
      { kind: "toolCall", id: "call_2", name: "read_file", args: '{"path":"a.ts"}' },
      { kind: "usage", usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } },
      { kind: "finish", reason: "tool_calls" },
    ]);
  });

  it("keeps a model without the responses advertisement on chat completions", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        return sse(['data: {"choices":[{"delta":{"content":"ok"}}]}', "data: [DONE]"]);
      })
    );
    const client = new OmniRouteClient({ baseUrl: "http://x/v1" });
    const events: StreamEvent[] = [];
    for await (const event of client.streamChat(request, new AbortController().signal)) {
      events.push(event);
    }
    expect(urls).toEqual(["http://x/v1/chat/completions"]);
    expect(events).toEqual([{ kind: "text", text: "ok" }]);
    expect(JSON.parse(String((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body))).toEqual(request);
  });

  it("keeps parallel calls and a later stream isolated", async () => {
    const client = new OmniRouteClient({ baseUrl: "http://x/v1" });
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"item_a","call_id":"call_A","name":"read_file"}}',
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"item_b","call_id":"call_B","name":"write_file"}}',
      'data: {"type":"response.function_call_arguments.delta","item_id":"item_b","delta":"{\\"path\\":\\"b\\"}"}',
      'data: {"type":"response.function_call_arguments.done","item_id":"item_a","arguments":"{\\"path\\":\\"a\\"}"}',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}',
    ])));
    const first: StreamEvent[] = [];
    for await (const event of client.streamChat(request, new AbortController().signal, "responses")) first.push(event);
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"type":"response.output_text.delta","delta":"ok"}',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}',
    ])));
    const second: StreamEvent[] = [];
    for await (const event of client.streamChat(request, new AbortController().signal, "responses")) second.push(event);
    expect(first.filter((event) => event.kind === "toolCall")).toEqual([
      { kind: "toolCall", id: "call_A", name: "read_file", args: '{"path":"a"}' },
      { kind: "toolCall", id: "call_B", name: "write_file", args: '{"path":"b"}' },
    ]);
    expect(second).toEqual([
      { kind: "text", text: "ok" },
      { kind: "usage", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      { kind: "finish", reason: "stop" },
    ]);
  });

  it("surfaces a failed response instead of an empty success", async () => {
    const client = new OmniRouteClient({ baseUrl: "http://x/v1" });
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"upstream failed"}}}',
    ])));
    await expect(client.streamChat(request, new AbortController().signal, "responses").next()).rejects.toMatchObject({
      message: expect.stringContaining("upstream failed"),
      info: { status: 500 },
    });
    await expect(client.streamChat(request, new AbortController().signal, "responses").next()).rejects.toBeInstanceOf(
      OmniRouteRequestError
    );
  });

  it("rejects a completed response whose status says failed", async () => {
    const client = new OmniRouteClient({ baseUrl: "http://x/v1" });
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"type":"response.completed","response":{"status":"failed","error":{"code":"rate_limit_exceeded","message":"slow down"}}}',
    ])));
    await expect(client.streamChat(request, new AbortController().signal, "responses").next()).rejects.toMatchObject({
      message: expect.stringContaining("slow down"),
      info: { status: 429 },
    });
  });

  it("rejects a top-level error event", async () => {
    const client = new OmniRouteClient({ baseUrl: "http://x/v1" });
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"type":"error","code":"server_error","message":"boom"}',
    ])));
    await expect(client.streamChat(request, new AbortController().signal, "responses").next()).rejects.toMatchObject({
      message: expect.stringContaining("boom"),
      info: { status: 500 },
    });
  });

  it("marks a tool call that never received arguments as cut off", async () => {
    const result = await collect([
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"item_9","call_id":"call_9","name":"read_file"}}',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}',
    ]);
    expect(result.events).toContainEqual({
      kind: "toolCall",
      id: "call_9",
      name: "read_file",
      args: "",
      cutOff: true,
    });
    expect(result.events.at(-1)).toEqual({ kind: "finish", reason: "tool_calls" });
  });

  it("routes argument deltas by the response output index when item ids are absent", async () => {
    const result = await collect([
      'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"item_a","call_id":"call_A","name":"read_file"}}',
      'data: {"type":"response.output_item.added","output_index":2,"item":{"type":"function_call","id":"item_b","call_id":"call_B","name":"write_file"}}',
      'data: {"type":"response.function_call_arguments.delta","output_index":2,"delta":"{\\"path\\":\\"b\\"}"}',
      'data: {"type":"response.function_call_arguments.done","output_index":1,"arguments":"{\\"path\\":\\"a\\"}"}',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}',
    ]);
    expect(result.events.filter((event) => event.kind === "toolCall")).toEqual([
      { kind: "toolCall", id: "call_A", name: "read_file", args: '{"path":"a"}' },
      { kind: "toolCall", id: "call_B", name: "write_file", args: '{"path":"b"}' },
    ]);
  });

  it("keeps arguments when only the argument event carries an output index", async () => {
    const result = await collect([
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"item_u","call_id":"call_u","name":"read_file"}}',
      'data: {"type":"response.function_call_arguments.done","output_index":4,"arguments":"{\\"path\\":\\"u\\"}"}',
    ]);
    expect(result.events).toContainEqual({
      kind: "toolCall",
      id: "call_u",
      name: "read_file",
      args: '{"path":"u"}',
    });
  });

  it("does not guess which call owns arguments when several calls are open", async () => {
    const result = await collect([
      'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"item_a","call_id":"call_A","name":"read_file"}}',
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"item_b","call_id":"call_B","name":"write_file"}}',
      'data: {"type":"response.function_call_arguments.done","output_index":2,"arguments":"{\\"path\\":\\"foreign\\"}"}',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}',
    ]);
    expect(result.events.filter((event) => event.kind === "toolCall")).toEqual([
      { kind: "toolCall", id: "call_A", name: "read_file", args: "", cutOff: true },
      { kind: "toolCall", id: "call_B", name: "write_file", args: "", cutOff: true },
    ]);
  });

  it("reports a tool call cut off by a closed stream instead of dropping it", async () => {
    const result = await collect([
      'data: {"type":"response.output_text.delta","delta":"partial"}',
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"item_z","call_id":"call_z","name":"read_file"}}',
    ]);
    expect(result.events).toEqual([
      { kind: "text", text: "partial" },
      { kind: "toolCall", id: "call_z", name: "read_file", args: "", cutOff: true },
      { kind: "finish", reason: "length" },
    ]);
  });
});

describe("responses endpoint predicate", () => {
  it("requires an explicit responses endpoint and ignores the model id", () => {
    expect(usesResponsesProtocol({ supported_endpoints: ["responses"] })).toBe(true);
    expect(usesResponsesProtocol({})).toBe(false);
    expect(usesResponsesProtocol({ supported_endpoints: [] })).toBe(false);
    expect(usesResponsesProtocol({ supported_endpoints: ["chat", "responses"] })).toBe(false);
    expect(usesResponsesProtocol({ supported_endpoints: [" Responses "] })).toBe(true);
    expect(usesResponsesProtocol({ supported_endpoints: ["responses", "responses"] })).toBe(true);
    expect(usesResponsesProtocol({ supported_endpoints: [{ toString: null }] })).toBe(false);
  });
});

describe("provider protocol selection", () => {
  afterEach(() => vi.unstubAllGlobals());

  function selectionProvider() {
    setMockConfig({ baseUrl: "http://gateway.test/v1" });
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "alpha", supported_endpoints: ["responses"] },
              { id: "beta", supported_endpoints: ["chat", "responses"] },
              { id: "gamma" },
            ],
          }),
          { status: 200 }
        );
      }
      return sse(['data: {"type":"response.output_text.delta","delta":"ok"}', 'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}']);
    });
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OmniRouteChatProvider({
      context: fakeContext() as never,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      onActivity: () => undefined,
    });
    return { provider, fetchMock };
  }

  it("sends an advertised responses model to /responses and leaves every other model on chat", async () => {
    const { provider, fetchMock } = selectionProvider();
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) } as never;
    const infos = await provider.provideLanguageModelChatInformation({ silent: true }, token);
    const byId = new Map(infos.map((info) => [info.id, info]));

    for (const id of ["alpha", "beta", "gamma"]) {
      await provider.provideLanguageModelChatResponse(
        byId.get(id)!,
        [{ role: 1, content: [{ type: "text", value: "hi" }] }] as never,
        {} as never,
        { report: () => undefined } as never,
        token
      );
    }

    const urls = fetchMock.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.endsWith("/responses") || url.endsWith("/chat/completions"));
    expect(urls).toEqual([
      "http://gateway.test/v1/responses",
      "http://gateway.test/v1/chat/completions",
      "http://gateway.test/v1/chat/completions",
    ]);
  });
});
