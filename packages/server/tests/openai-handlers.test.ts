import { createProviderRegistry, simulateReadableStream } from "ai";
import { MockLanguageModelV4, MockProviderV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { anthropicHandler, createServer, openaiHandler } from "../src";
import { createOpenAIExecutor } from "../src/handlers/batch-worker";

type ModelConfig = NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>;
type SetupOptions = {
  streamFailure?: boolean;
  stream?: ModelConfig["doStream"];
  generate?: ModelConfig["doGenerate"];
};

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const defaultGenerate: NonNullable<ModelConfig["doGenerate"]> = {
  content: [{ type: "text", text: "ok" }],
  finishReason: { unified: "stop", raw: undefined },
  usage,
  warnings: [],
};

function textParts(id: string, delta: string) {
  return [
    { type: "text-start" as const, id },
    { type: "text-delta" as const, id, delta },
    { type: "text-end" as const, id },
  ];
}

function toolInputParts(id: string, toolName: string, input: string) {
  return [
    { type: "tool-input-start" as const, id, toolName },
    { type: "tool-input-delta" as const, id, delta: input },
    { type: "tool-input-end" as const, id },
    // Real providers emit the parsed tool call after the input stream ends.
    { type: "tool-call" as const, toolCallId: id, toolName, input },
  ];
}

function finishPart(unified: "stop" | "tool-calls" | "length" | "error") {
  return {
    type: "finish" as const,
    finishReason: { unified, raw: undefined },
    logprobs: undefined,
    usage,
  };
}

function defaultDoStream(): NonNullable<ModelConfig["doStream"]> {
  return {
    stream: simulateReadableStream({
      chunks: [...textParts("text-1", "ok"), finishPart("stop")],
    }),
  };
}

function createApp(config: Partial<ModelConfig> = {}) {
  const model = new MockLanguageModelV4({
    ...config,
    doGenerate: config.doGenerate ?? defaultGenerate,
    doStream: config.doStream ?? defaultDoStream(),
  });
  const provider = new MockProviderV4({ languageModels: { model } });
  const registry = createProviderRegistry({ test: provider });
  const { app } = createServer({ registry, handlers: [openaiHandler(), anthropicHandler()] });
  return { app, model };
}

function setupServer(options: SetupOptions = {}) {
  return createApp({
    doGenerate: options.generate,
    doStream: options.streamFailure
      ? async () => {
          throw new Error("model stream failed");
        }
      : options.stream,
  });
}

async function post(path: string, body: Record<string, unknown>, options: SetupOptions = {}) {
  const { app, model } = setupServer(options);
  const response = await app.fetch(
    new Request(`http://localhost/v1/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "test:model", ...body }),
    }),
  );
  return { response, model };
}

function parseSse(payload: string) {
  return payload
    .split("\n\n")
    .filter((frame) => frame.length > 0)
    .map((frame) => {
      const [eventLine = "", dataLine = ""] = frame.split("\n");
      return { event: eventLine.replace(/^event: /, ""), data: JSON.parse(dataLine.slice(6)) };
    });
}

function parseChatChunks(payload: string) {
  return payload
    .split("\n\n")
    .flatMap((frame) => frame.split("\n"))
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)));
}

describe("OpenAI prompt instructions", () => {
  it("extracts ordered system and developer chat messages for non-streaming calls", async () => {
    const { response, model } = await post("chat/completions", {
      messages: [
        { role: "system", content: "system one" },
        { role: "developer", content: "developer two" },
        { role: "user", content: "hello" },
        { role: "system", content: "system three" },
      ],
    });

    expect(response.status).toBe(200);
    expect(model.doGenerateCalls[0].prompt).toContainEqual({
      role: "system",
      content: "system one\ndeveloper two\nsystem three",
    });
    expect(model.doGenerateCalls[0].prompt.some((message) => message.role === "user")).toBe(true);
  });

  it("joins the text parts of array system messages", async () => {
    const { response, model } = await post("chat/completions", {
      messages: [
        {
          role: "system",
          content: [
            { type: "text", text: "line one" },
            { type: "text", text: "line two" },
          ],
        },
        { role: "user", content: "hello" },
      ],
    });

    expect(response.status).toBe(200);
    expect(model.doGenerateCalls[0].prompt).toContainEqual({
      role: "system",
      content: "line one\nline two",
    });
  });

  it("extracts system chat messages for streaming calls and preserves tools", async () => {
    const { response, model } = await post("chat/completions", {
      stream: true,
      messages: [
        { role: "system", content: "follow these rules" },
        { role: "user", content: "hello" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            description: "look up data",
            parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
          },
        },
      ],
    });

    const payload = await response.text();
    expect(response.status).toBe(200);
    expect(payload).toContain('"content":"ok"');
    expect(payload).toContain('"finish_reason":"stop"');
    expect(model.doStreamCalls[0].prompt).toContainEqual({
      role: "system",
      content: "follow these rules",
    });
    expect(model.doStreamCalls[0].tools).toEqual([
      {
        type: "function",
        name: "lookup",
        description: "look up data",
        inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      },
    ]);
  });

  it("returns non-streaming Chat Completions tool calls", async () => {
    const { response } = await post(
      "chat/completions",
      {
        messages: [{ role: "user", content: "look up" }],
        tools: [
          {
            type: "function",
            function: {
              name: "lookup",
              parameters: { type: "object", properties: { q: { type: "string" } } },
            },
          },
        ],
      },
      {
        generate: {
          content: [
            { type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: '{"q":"x"}' },
          ],
          finishReason: { unified: "tool-calls", raw: undefined },
          usage,
          warnings: [],
        },
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: [
              {
                id: "call-1",
                type: "function",
                function: { name: "lookup", arguments: '{"q":"x"}' },
              },
            ],
          },
        },
      ],
    });
  });

  it("indexes streamed tool calls", async () => {
    const { response } = await post(
      "chat/completions",
      {
        messages: [{ role: "user", content: "hello" }],
        stream: true,
        tools: [
          {
            type: "function",
            function: {
              name: "lookup",
              parameters: { type: "object", properties: { q: { type: "string" } } },
            },
          },
        ],
      },
      {
        stream: {
          stream: simulateReadableStream({
            chunks: [
              ...toolInputParts("call-1", "lookup", '{"q":"a"}'),
              ...toolInputParts("call-2", "lookup", '{"q":"b"}'),
              finishPart("tool-calls"),
            ],
          }),
        },
      },
    );

    const payload = await response.text();
    const toolCalls = parseChatChunks(payload).flatMap(
      (chunk) => chunk.choices?.[0]?.delta?.tool_calls ?? [],
    );
    expect(response.status).toBe(200);
    expect(toolCalls.map((toolCall) => toolCall.index)).toEqual([0, 1]);
    expect(toolCalls.map((toolCall) => toolCall.id)).toEqual(["call-1", "call-2"]);
    expect(toolCalls.map((toolCall) => toolCall.function.arguments)).toEqual([
      '{"q":"a"}',
      '{"q":"b"}',
    ]);
    expect(payload).toContain('"finish_reason":"tool_calls"');
  });

  it("accepts EasyInputMessage objects without a type field", async () => {
    const { response, model } = await post("responses", {
      input: [{ role: "user", content: "hello" }],
    });

    expect(response.status).toBe(200);
    expect(model.doGenerateCalls[0].prompt).toContainEqual({
      role: "user",
      content: [{ type: "text", text: "hello" }],
    });
  });

  it("replays function calls and their outputs as a valid tool exchange", async () => {
    const { response, model } = await post("responses", {
      input: [
        { type: "function_call", call_id: "call-1", name: "lookup", arguments: '{"q":"a"}' },
        { type: "function_call", call_id: "call-2", name: "lookup", arguments: '{"q":"b"}' },
        { type: "function_call_output", call_id: "call-1", output: "first" },
        { type: "function_call_output", call_id: "call-2", output: "second" },
        { role: "assistant", content: [{ type: "output_text", text: "previous answer" }] },
      ],
    });

    expect(response.status).toBe(200);
    expect(model.doGenerateCalls[0].prompt).toContainEqual({
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { q: "a" } },
        { type: "tool-call", toolCallId: "call-2", toolName: "lookup", input: { q: "b" } },
      ],
    });
    expect(model.doGenerateCalls[0].prompt).toContainEqual(
      expect.objectContaining({ role: "tool" }),
    );
    expect(model.doGenerateCalls[0].prompt[1].content).toEqual([
      expect.objectContaining({ type: "tool-result", toolCallId: "call-1", toolName: "lookup" }),
      expect.objectContaining({ type: "tool-result", toolCallId: "call-2", toolName: "lookup" }),
    ]);
    expect(model.doGenerateCalls[0].prompt).toContainEqual({
      role: "assistant",
      content: [{ type: "text", text: "previous answer" }],
    });
  });

  it("extracts developer messages for non-streaming Responses calls", async () => {
    const { response, model } = await post("responses", {
      input: [
        { type: "message", role: "developer", content: "developer instruction" },
        { type: "message", role: "user", content: "hello" },
      ],
    });

    expect(response.status).toBe(200);
    expect(model.doGenerateCalls[0].prompt).toContainEqual({
      role: "system",
      content: "developer instruction",
    });
  });

  it("appends Response instructions after input system messages for streaming calls", async () => {
    const { response, model } = await post("responses", {
      stream: true,
      instructions: "top-level instruction",
      input: [
        { type: "message", role: "system", content: "input system instruction" },
        { type: "message", role: "user", content: "hello" },
      ],
    });

    const payload = await response.text();
    expect(response.status).toBe(200);
    expect(payload).toContain('"type":"response.completed"');
    expect(model.doStreamCalls[0].prompt).toContainEqual({
      role: "system",
      content: "input system instruction\ntop-level instruction",
    });
  });

  it("returns an OpenAI 400 error for an invalid chat prompt", async () => {
    const { response } = await post("chat/completions", { messages: [] });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { type: "invalid_request_error", param: null, code: null },
    });
  });

  it("returns an OpenAI 400 error for an invalid non-streaming Responses prompt", async () => {
    const { response } = await post("responses", { input: [] });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { type: "invalid_request_error" } });
  });

  it("returns an OpenAI 400 error for an invalid streaming Responses prompt", async () => {
    const { response } = await post("responses", { input: [], stream: true });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { type: "invalid_request_error" } });
  });
});

describe("OpenAI batch executor", () => {
  it("extracts system messages for batch chat completions", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: defaultGenerate,
      doStream: defaultDoStream(),
    });
    const registry = createProviderRegistry({
      test: new MockProviderV4({ languageModels: { model } }),
    });
    const executor = createOpenAIExecutor("/v1/chat/completions");

    const result = await executor(
      {
        custom_id: "req-1",
        body: {
          model: "test:model",
          messages: [
            { role: "system", content: "be brief" },
            { role: "user", content: "hello" },
          ],
        },
      },
      { registry },
    );

    expect(result.status_code).toBe(200);
    expect(model.doGenerateCalls[0].prompt).toContainEqual({ role: "system", content: "be brief" });
    expect(result.body).toMatchObject({
      object: "chat.completion",
      choices: [{ message: { content: "ok" } }],
    });
  });

  it("reports invalid batch prompts as a 400 error body", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: defaultGenerate,
      doStream: defaultDoStream(),
    });
    const registry = createProviderRegistry({
      test: new MockProviderV4({ languageModels: { model } }),
    });
    const executor = createOpenAIExecutor("/v1/chat/completions");

    const result = await executor(
      { custom_id: "req-2", body: { model: "test:model", messages: [] } },
      { registry },
    );

    expect(result.status_code).toBe(400);
    expect(result.body).toMatchObject({ error: { type: "invalid_request_error" } });
  });
});

describe("OpenAI streaming protocol", () => {
  it("names every Responses SSE frame after its event type", async () => {
    const { response, model } = await post("responses", {
      stream: true,
      instructions: "top-level instruction",
      input: [
        { type: "message", role: "system", content: "input system instruction" },
        { type: "message", role: "user", content: "hello" },
      ],
    });

    const payload = await response.text();
    const frames = payload.split("\n\n").filter((frame) => frame.length > 0);
    expect(response.status).toBe(200);
    expect(frames.every((frame) => frame.startsWith("event: "))).toBe(true);
    expect(JSON.parse(frames[0].split("\n")[1].slice(6)).sequence_number).toBe(0);
    expect(
      frames.map((frame) => JSON.parse(frame.split("\n")[1].slice(6)).sequence_number),
    ).toEqual(frames.map((_, index) => index));
    expect(payload).toContain("event: response.completed\ndata: ");
    for (const frame of frames) {
      const [eventLine, dataLine = ""] = frame.split("\n");
      expect(eventLine).toBe(`event: ${JSON.parse(dataLine.slice(6)).type}`);
    }
    expect(model.doStreamCalls[0].prompt).toContainEqual({
      role: "system",
      content: "input system instruction\ntop-level instruction",
    });
  });

  it("creates the Response with an in-progress status", async () => {
    const { response } = await post("responses", { input: "hello", stream: true });
    const frames = parseSse(await response.text());

    expect(frames[0]).toMatchObject({
      event: "response.created",
      data: { response: { status: "in_progress" } },
    });
    expect(frames[1]).toMatchObject({
      event: "response.in_progress",
      data: { response: { status: "in_progress" } },
    });
  });

  it("uses separate output items for interleaved text and tool calls", async () => {
    const { response } = await post(
      "responses",
      {
        input: "hello",
        stream: true,
        tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      },
      {
        stream: {
          stream: simulateReadableStream({
            chunks: [
              ...textParts("text-1", "a"),
              ...toolInputParts("call-1", "lookup", "{}"),
              ...textParts("text-2", "b"),
              finishPart("stop"),
            ],
          }),
        },
      },
    );
    const frames = parseSse(await response.text());
    const added = frames.filter((frame) => frame.event === "response.output_item.added");
    const done = frames.filter((frame) => frame.event === "response.output_item.done");
    const completed = frames.find((frame) => frame.event === "response.completed");
    const argumentsDelta = frames.find(
      (frame) => frame.event === "response.function_call_arguments.delta",
    );

    expect(added.map((frame) => frame.data.output_index)).toEqual([0, 1, 2]);
    expect(added.map((frame) => frame.data.item.type)).toEqual([
      "message",
      "function_call",
      "message",
    ]);
    expect(added.map((frame) => frame.data.item.status)).toEqual([
      "in_progress",
      "in_progress",
      "in_progress",
    ]);
    expect(added[0].data.item.content).toEqual([]);
    expect(
      frames.find((frame) => frame.event === "response.content_part.added")?.data.part,
    ).toMatchObject({
      type: "output_text",
      logprobs: [],
    });
    expect(
      frames.find((frame) => frame.event === "response.output_text.done")?.data.logprobs,
    ).toEqual([]);
    expect(
      frames.find((frame) => frame.event === "response.function_call_arguments.done")?.data,
    ).not.toHaveProperty("name");
    expect(added[2].data.item.id).not.toBe(added[0].data.item.id);
    expect(done.map((frame) => frame.data.item.status)).toEqual([
      "completed",
      "completed",
      "completed",
    ]);
    expect(argumentsDelta?.data).toMatchObject({
      output_index: 1,
      item_id: added[1].data.item.id,
      delta: "{}",
    });
    expect(completed?.data.response).toMatchObject({
      status: "completed",
      output_text: "ab",
      output: [
        { type: "message" },
        { type: "function_call", status: "completed" },
        { type: "message" },
      ],
    });
  });

  it("emits response.failed when the model finishes with an error", async () => {
    const { response } = await post(
      "responses",
      { input: "hello", stream: true },
      {
        stream: {
          stream: simulateReadableStream({ chunks: [finishPart("error")] }),
        },
      },
    );
    const frames = parseSse(await response.text());
    const last = frames[frames.length - 1];

    expect(last.event).toBe("response.failed");
    expect(last.data.response).toMatchObject({
      status: "failed",
      error: { code: "server_error", message: "Model response failed" },
    });
  });

  it("emits response.incomplete when the token limit is reached", async () => {
    const { response } = await post(
      "responses",
      { input: "hello", stream: true },
      {
        stream: {
          stream: simulateReadableStream({
            chunks: [...textParts("text-1", "ok"), finishPart("length")],
          }),
        },
      },
    );
    const frames = parseSse(await response.text());
    const last = frames[frames.length - 1];

    expect(last.event).toBe("response.incomplete");
    expect(last.data.response).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    });
    expect(frames.some((frame) => frame.event === "response.completed")).toBe(false);
  });

  it("marks filtered Responses as incomplete", async () => {
    const { response } = await post(
      "responses",
      { input: "hello", stream: true },
      {
        stream: {
          stream: simulateReadableStream({
            chunks: [
              ...textParts("text-1", "ok"),
              {
                ...finishPart("stop"),
                finishReason: { unified: "content-filter", raw: undefined },
              },
            ],
          }),
        },
      },
    );
    const frames = parseSse(await response.text());
    const last = frames[frames.length - 1];

    expect(last.event).toBe("response.incomplete");
    expect(last.data.response).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
      completed_at: null,
    });
  });

  it("marks non-streaming responses incomplete at the token limit", async () => {
    const { response } = await post(
      "responses",
      { input: "hello" },
      { generate: { ...defaultGenerate, finishReason: { unified: "length", raw: undefined } } },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    });
  });

  it("emits the OpenAI usage-only final chunk when requested", async () => {
    const { response } = await post("chat/completions", {
      messages: [{ role: "user", content: "hello" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    const chunks = parseChatChunks(await response.text());

    expect(response.status).toBe(200);
    expect(chunks.slice(0, -1).every((chunk) => typeof chunk.obfuscation === "string")).toBe(true);
    expect(chunks.slice(0, -1).every((chunk) => chunk.usage === null)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });

  it("omits usage from streamed chunks unless requested", async () => {
    const { response } = await post("chat/completions", {
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });
    const chunks = parseChatChunks(await response.text());

    expect(chunks.every((chunk) => !Object.hasOwn(chunk, "usage"))).toBe(true);
    expect(chunks.every((chunk) => typeof chunk.obfuscation === "string")).toBe(true);
  });

  it("reports in-stream model errors in Chat Completions SSE", async () => {
    const { response } = await post(
      "chat/completions",
      { messages: [{ role: "user", content: "hello" }], stream: true },
      { streamFailure: true },
    );
    const payload = await response.text();

    expect(response.status).toBe(200);
    expect(payload).toContain(
      '"error":{"message":"model stream failed","type":"server_error","param":null,"code":null}',
    );
    expect(payload).toContain("[DONE]");
    expect(payload).not.toContain('"finish_reason":"stop"');
  });

  it("rejects unsupported Chat Completions parameters instead of ignoring them", async () => {
    const { response } = await post("chat/completions", {
      messages: [{ role: "user", content: "hello" }],
      response_format: { type: "json_object" },
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { type: "invalid_request_error", message: expect.stringContaining("response_format") },
    });
  });

  it("returns a 400 error for malformed historical tool call arguments", async () => {
    const { response } = await post("chat/completions", {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            { id: "call-1", type: "function", function: { name: "lookup", arguments: "{" } },
          ],
        },
        { role: "user", content: "continue" },
      ],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { type: "invalid_request_error", message: expect.stringContaining("valid JSON") },
    });
  });

  it("reports in-stream model errors in Responses SSE", async () => {
    const { response } = await post(
      "responses",
      { input: "hello", stream: true },
      { streamFailure: true },
    );
    const payload = await response.text();
    const frames = parseSse(payload);
    const last = frames[frames.length - 1];

    expect(response.status).toBe(200);
    expect(last.event).toBe("response.failed");
    expect(last.data).toMatchObject({
      type: "response.failed",
      response: {
        status: "failed",
        error: { code: "server_error", message: "model stream failed" },
      },
    });
    expect(frames.some((frame) => frame.event === "response.completed")).toBe(false);
  });
});
