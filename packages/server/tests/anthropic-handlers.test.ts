import { createProviderRegistry, simulateReadableStream } from "ai";
import { MockLanguageModelV4, MockProviderV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { anthropicHandler, createServer } from "../src";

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

function finishPart(unified: "stop" | "tool-calls") {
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

function setupServer(options: SetupOptions = {}) {
  const model = new MockLanguageModelV4({
    doGenerate: options.generate ?? defaultGenerate,
    doStream: options.streamFailure
      ? async () => {
          throw new Error("model stream failed");
        }
      : (options.stream ?? defaultDoStream()),
  });
  const provider = new MockProviderV4({ languageModels: { model } });
  const registry = createProviderRegistry({ test: provider });
  const { app } = createServer({ registry, handlers: [anthropicHandler()] });
  return { app, model };
}

async function post(body: Record<string, unknown>, options: SetupOptions = {}) {
  const { app, model } = setupServer(options);
  const response = await app.fetch(
    new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test:model",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
        ...body,
      }),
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

describe("Anthropic Messages", () => {
  it("joins array system prompts into a single system message", async () => {
    const { response, model } = await post({
      system: [
        { type: "text", text: "one" },
        { type: "text", text: "two" },
      ],
    });

    expect(response.status).toBe(200);
    expect(model.doGenerateCalls[0].prompt).toContainEqual({ role: "system", content: "one\ntwo" });
  });

  it("keeps string system prompts unchanged", async () => {
    const { response, model } = await post({ system: "be brief" });

    expect(response.status).toBe(200);
    expect(model.doGenerateCalls[0].prompt).toContainEqual({ role: "system", content: "be brief" });
  });

  it("returns non-streaming tool calls as tool_use blocks", async () => {
    const { response } = await post(
      {},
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
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "call-1", name: "lookup", input: { q: "x" } }],
    });
  });

  it("streams text with a single matched content block", async () => {
    const { response } = await post({ stream: true });
    const frames = parseSse(await response.text());

    expect(frames.map((frame) => frame.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(frames[1].data).toMatchObject({ index: 0, content_block: { type: "text", text: "" } });
    expect(frames[2].data).toMatchObject({ index: 0, delta: { type: "text_delta", text: "ok" } });
    expect(frames[3].data).toEqual({ type: "content_block_stop", index: 0 });
    expect(frames[4].data).toMatchObject({
      delta: { stop_reason: "end_turn" },
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });

  it("streams tool calls without an empty text block", async () => {
    const { response, model } = await post(
      {
        stream: true,
        tools: [
          {
            name: "lookup",
            description: "look up",
            input_schema: { type: "object", properties: { q: { type: "string" } } },
          },
        ],
      },
      {
        stream: {
          stream: simulateReadableStream({
            chunks: [...toolInputParts("call-1", "lookup", '{"q":"x"}'), finishPart("tool-calls")],
          }),
        },
      },
    );
    const frames = parseSse(await response.text());

    expect(frames.map((frame) => frame.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(frames[1].data).toEqual({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "call-1", name: "lookup", input: {} },
    });
    expect(frames[2].data).toMatchObject({
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"q":"x"}' },
    });
    expect(frames[4].data).toMatchObject({ delta: { stop_reason: "tool_use" } });
    expect(model.doStreamCalls[0].tools).toEqual([
      {
        type: "function",
        name: "lookup",
        description: "look up",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
      },
    ]);
  });

  it("closes the text block before starting a tool call", async () => {
    const { response } = await post(
      { stream: true, tools: [{ name: "lookup", input_schema: { type: "object" } }] },
      {
        stream: {
          stream: simulateReadableStream({
            chunks: [
              ...textParts("text-1", "sure"),
              ...toolInputParts("call-1", "lookup", "{}"),
              finishPart("tool-calls"),
            ],
          }),
        },
      },
    );
    const frames = parseSse(await response.text());
    const starts = frames.filter((frame) => frame.event === "content_block_start");
    const stops = frames.filter((frame) => frame.event === "content_block_stop");

    expect(starts.map((frame) => [frame.data.index, frame.data.content_block.type])).toEqual([
      [0, "text"],
      [1, "tool_use"],
    ]);
    expect(stops.map((frame) => frame.data.index)).toEqual([0, 1]);
  });

  it("preserves a provider stop reason and an unambiguous stop sequence", async () => {
    const { response } = await post(
      { stop_sequences: ["END"] },
      {
        generate: {
          ...defaultGenerate,
          finishReason: { unified: "stop", raw: "stop_sequence" },
        },
      },
    );

    expect(await response.json()).toMatchObject({
      stop_reason: "stop_sequence",
      stop_sequence: "END",
    });
  });

  it("separates cached tokens from uncached input usage", async () => {
    const { response } = await post(
      {},
      {
        generate: {
          ...defaultGenerate,
          usage: {
            inputTokens: { total: 20, noCache: 10, cacheRead: 6, cacheWrite: 4 },
            outputTokens: { total: 3, text: 2, reasoning: 1 },
          },
        },
      },
    );
    const body = await response.json();

    expect(body.usage).toMatchObject({
      input_tokens: 10,
      cache_read_input_tokens: 6,
      cache_creation_input_tokens: 4,
      output_tokens_details: { thinking_tokens: 1 },
    });
  });

  it("streams tool input deltas as they arrive", async () => {
    const { response } = await post(
      {
        stream: true,
        tools: [{ name: "lookup", input_schema: { type: "object" } }],
      },
      {
        stream: {
          stream: simulateReadableStream({
            chunks: [
              { type: "tool-input-start", id: "call-1", toolName: "lookup" },
              { type: "tool-input-delta", id: "call-1", delta: '{"q":' },
              { type: "tool-input-delta", id: "call-1", delta: '"x"}' },
              { type: "tool-input-end", id: "call-1" },
              {
                type: "tool-call",
                toolCallId: "call-1",
                toolName: "lookup",
                input: '{""q"":""x""}',
              },
              finishPart("tool-calls"),
            ],
          }),
        },
      },
    );
    const frames = parseSse(await response.text()).filter(
      (frame) => frame.event === "content_block_delta",
    );

    expect(frames.map((frame) => frame.data.delta.partial_json)).toEqual(['{"q":', '"x"}']);
  });

  it("rejects mixed tool results and ordinary content rather than dropping either", async () => {
    const { response } = await post({
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call-1", content: "done" },
            { type: "text", text: "also keep this" },
          ],
        },
      ],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        type: "invalid_request_error",
        message: expect.stringContaining("Mixing tool_result"),
      },
    });
  });

  it("reports in-stream errors without a message_stop", async () => {
    const { response } = await post({ stream: true }, { streamFailure: true });
    const frames = parseSse(await response.text());

    expect(frames.map((frame) => frame.event)).toEqual(["message_start", "error"]);
    expect(frames[1].data).toMatchObject({
      error: { type: "api_error", message: "model stream failed" },
    });
  });

  it("returns Anthropic error envelopes for non-streaming model failures", async () => {
    const { response } = await post(
      {},
      {
        generate: async () => {
          throw new Error("model failed");
        },
      },
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      type: "error",
      error: { type: "api_error", message: "model failed" },
    });
  });

  it("returns an Anthropic 400 error for an empty message list", async () => {
    const { response } = await post({ messages: [] });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
  });

  it("returns an Anthropic 400 error for an empty streaming message list", async () => {
    const { response } = await post({ messages: [], stream: true });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
  });

  it("rejects file image sources", async () => {
    const { response } = await post({
      messages: [
        {
          role: "user",
          content: [{ type: "image", source: { type: "file", file_id: "file-1" } }],
        },
      ],
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
  });
});
