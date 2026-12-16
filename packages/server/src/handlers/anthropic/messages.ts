import type {
  ImageBlockParam,
  MessageCreateParamsBase,
  MessageDeltaUsage,
  Tool,
  ToolChoice,
  ToolResultBlockParam,
  ToolUseBlockParam,
  Usage,
} from "@anthropic-ai/sdk/resources/messages";
import { generateText, streamText } from "ai";
import type { LanguageModelUsage, ModelMessage } from "ai";
import { defineHandler } from "h3";
import type { H3 } from "h3";
import { HTTPError } from "h3";

import type { ServerContext } from "../../types";
import { generateId, isInvalidRequestError, sseEvent, toJsonSchema } from "../../utils";

type RequestBody = MessageCreateParamsBase & Record<string, unknown>;

// --- Conversion ---

export function convertMessages(body: RequestBody): {
  messages: ModelMessage[];
  system: string | undefined;
} {
  const messages: ModelMessage[] = [];
  const pendingToolResults: Array<{
    toolCallId: string;
    toolName: string;
    output: string;
    isError: boolean;
  }> = [];

  for (const msg of body.messages) {
    if (typeof msg.content === "string") {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }

    if (msg.role === "user") {
      const parts: Array<{ type: "text"; text: string } | { type: "image"; image: URL | string }> =
        [];
      let hasToolResults = false;

      for (const block of msg.content) {
        if (block.type === "text") {
          parts.push({ type: "text", text: block.text });
        } else if (block.type === "image") {
          const img = block as ImageBlockParam;
          if (img.source.type === "base64") {
            parts.push({
              type: "image",
              image: `data:${img.source.media_type};base64,${img.source.data}`,
            });
          } else if (img.source.type === "url") {
            parts.push({ type: "image", image: new URL(img.source.url) });
          } else {
            throw new HTTPError({
              status: 400,
              message: "File image sources are not supported",
              data: { errorType: "invalid_request_error", format: "anthropic" },
            });
          }
        } else if (block.type === "tool_result") {
          const tr = block as ToolResultBlockParam;
          hasToolResults = true;
          const output =
            typeof tr.content === "string"
              ? tr.content
              : (tr.content ?? [])
                  .map((part) => {
                    if (part.type !== "text") {
                      throw new HTTPError({
                        status: 400,
                        message: `Unsupported tool_result content block: ${part.type}`,
                        data: { errorType: "invalid_request_error", format: "anthropic" },
                      });
                    }
                    return part.text;
                  })
                  .join("\n");
          pendingToolResults.push({
            toolCallId: tr.tool_use_id,
            toolName: "",
            output,
            isError: tr.is_error === true,
          });
        } else {
          throw new HTTPError({
            status: 400,
            message: `Unsupported user content block: ${block.type}`,
            data: { errorType: "invalid_request_error", format: "anthropic" },
          });
        }
      }

      if (hasToolResults && parts.length > 0) {
        throw new HTTPError({
          status: 400,
          message: "Mixing tool_result with other user content blocks is not supported",
          data: { errorType: "invalid_request_error", format: "anthropic" },
        });
      }
      if (hasToolResults) {
        for (const tr of pendingToolResults) {
          messages.push({
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: tr.toolCallId,
                toolName: tr.toolName,
                output: tr.isError
                  ? { type: "error-text" as const, value: tr.output }
                  : { type: "text" as const, value: tr.output },
              },
            ],
          });
        }
        pendingToolResults.length = 0;
      } else if (parts.length > 0) {
        messages.push({ role: "user", content: parts });
      }
    } else if (msg.role === "assistant") {
      const textParts: string[] = [];
      const toolParts: Array<{
        type: "tool-call";
        toolCallId: string;
        toolName: string;
        input: unknown;
      }> = [];

      for (const block of msg.content) {
        if (block.type === "text") {
          textParts.push(block.text);
        } else if (block.type === "tool_use") {
          const tu = block as ToolUseBlockParam;
          toolParts.push({
            type: "tool-call",
            toolCallId: tu.id,
            toolName: tu.name,
            input: tu.input,
          });
        } else {
          throw new HTTPError({
            status: 400,
            message: `Unsupported assistant content block: ${block.type}`,
            data: { errorType: "invalid_request_error", format: "anthropic" },
          });
        }
      }

      if (toolParts.length > 0) {
        const content: Array<{ type: "text"; text: string } | (typeof toolParts)[number]> = [];
        if (textParts.length > 0) content.push({ type: "text", text: textParts.join("\n") });
        content.push(...toolParts);
        messages.push({ role: "assistant", content });
      } else {
        messages.push({ role: "assistant", content: textParts.join("\n") });
      }
    }
  }

  const system =
    typeof body.system === "string"
      ? body.system
      : body.system
          ?.map((block) => {
            if (block.cache_control) {
              throw new HTTPError({
                status: 400,
                message: "System block cache_control is not supported",
                data: { errorType: "invalid_request_error", format: "anthropic" },
              });
            }
            return block.text;
          })
          .join("\n");
  return { messages, system };
}

export function convertParams(body: RequestBody): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (body.temperature != null) params.temperature = body.temperature;
  if (body.top_p != null) params.topP = body.top_p;
  if (body.max_tokens != null) params.maxOutputTokens = body.max_tokens;
  if (body.stop_sequences) params.stopSequences = body.stop_sequences;
  if (body.tools?.length) {
    const tools: Record<string, unknown> = {};
    for (const t of body.tools) {
      if ("input_schema" in t) {
        const tool = t as Tool;
        if (tool.strict || tool.eager_input_streaming || tool.cache_control) {
          throw new HTTPError({
            status: 400,
            message: `Unsupported tool option for ${tool.name}`,
            data: { errorType: "invalid_request_error", format: "anthropic" },
          });
        }
        tools[tool.name] = {
          description: tool.description,
          inputSchema: toJsonSchema(tool.input_schema as Record<string, unknown>),
        };
      }
    }
    params.tools = tools;
  }
  if (body.tool_choice != null) {
    const tc = body.tool_choice as ToolChoice;
    if ("disable_parallel_tool_use" in tc && tc.disable_parallel_tool_use) {
      throw new HTTPError({
        status: 400,
        message: "tool_choice.disable_parallel_tool_use is not supported",
        data: { errorType: "invalid_request_error", format: "anthropic" },
      });
    }
    if (tc.type === "auto") {
      params.toolChoice = "auto";
    } else if (tc.type === "any") {
      params.toolChoice = "required";
    } else if (tc.type === "none") {
      params.toolChoice = "none";
    } else if (tc.type === "tool") {
      params.toolChoice = { type: "tool", toolName: tc.name };
    }
  }
  return params;
}

function getUncachedInputTokens(usage?: LanguageModelUsage): number | undefined {
  if (usage?.inputTokenDetails?.noCacheTokens != null) {
    return usage.inputTokenDetails.noCacheTokens;
  }
  if (usage?.inputTokens == null) return undefined;
  return Math.max(
    0,
    usage.inputTokens -
      (usage.inputTokenDetails?.cacheReadTokens ?? 0) -
      (usage.inputTokenDetails?.cacheWriteTokens ?? 0),
  );
}

export function convertUsage(usage?: LanguageModelUsage): Usage {
  return {
    cache_creation: null,
    cache_creation_input_tokens: usage?.inputTokenDetails?.cacheWriteTokens ?? null,
    cache_read_input_tokens: usage?.inputTokenDetails?.cacheReadTokens ?? null,
    inference_geo: null,
    input_tokens: getUncachedInputTokens(usage) ?? 0,
    output_tokens: usage?.outputTokens ?? 0,
    output_tokens_details:
      usage?.outputTokenDetails?.reasoningTokens == null
        ? null
        : { thinking_tokens: usage.outputTokenDetails.reasoningTokens },
    server_tool_use: null,
    service_tier: null,
    speed: null,
  };
}

export function mapStopReason(
  reason: string | undefined | null,
):
  | "end_turn"
  | "max_tokens"
  | "stop_sequence"
  | "tool_use"
  | "pause_turn"
  | "refusal"
  | "model_context_window_exceeded"
  | null {
  switch (reason) {
    case "stop":
    case "end_turn":
      return "end_turn";
    case "stop_sequence":
      return "stop_sequence";
    case "length":
    case "max_tokens":
      return "max_tokens";
    case "tool-calls":
    case "tool_use":
      return "tool_use";
    case "pause-turn":
    case "pause_turn":
      return "pause_turn";
    case "content-filter":
    case "refusal":
      return "refusal";
    case "model_context_window_exceeded":
      return "model_context_window_exceeded";
    case "error":
    case "other":
    default:
      return null;
  }
}

// --- Route ---

export function registerMessages(app: H3, context: ServerContext) {
  app.post(
    "/messages",
    defineHandler(async (event) => {
      const body = (await event.req.json()) as RequestBody;
      if (!body.model || !body.messages) {
        throw new HTTPError({
          status: 400,
          message: "Missing required fields: model, messages",
          data: { errorType: "invalid_request_error", format: "anthropic" },
        });
      }

      const model = context.registry.languageModel(body.model as never);
      const { messages, system } = convertMessages(body);
      if (messages.length === 0) {
        throw new HTTPError({
          status: 400,
          message: "Messages must not be empty",
          data: { errorType: "invalid_request_error", format: "anthropic" },
        });
      }
      const params = convertParams(body);
      const providerOptions = body.providerOptions as Parameters<
        typeof generateText
      >[0]["providerOptions"];

      if (body.stream) {
        const id = generateId("msg");
        let result: ReturnType<typeof streamText>;
        try {
          result = streamText({ model, system, messages, ...params, providerOptions });
        } catch (error) {
          if (isInvalidRequestError(error)) {
            throw new HTTPError({
              status: 400,
              message: error.message,
              data: { errorType: "invalid_request_error", format: "anthropic" },
            });
          }
          throw error;
        }
        const encoder = new TextEncoder();

        const stream = new ReadableStream({
          async start(controller) {
            const send = (data: string) => controller.enqueue(encoder.encode(data));
            let contentIndex = 0;
            let textBlock: number | null = null;
            const openBlocks = new Set<number>();
            const streamedToolBlocks = new Map<string, number>();

            const closeBlock = (index: number) => {
              if (!openBlocks.delete(index)) return;
              send(
                sseEvent(
                  "content_block_stop",
                  JSON.stringify({ type: "content_block_stop", index }),
                ),
              );
              if (textBlock === index) textBlock = null;
            };
            const closeTextBlock = () => {
              if (textBlock !== null) closeBlock(textBlock);
            };
            const closeOpenBlocks = () => {
              for (const index of [...openBlocks].sort((a, b) => a - b)) closeBlock(index);
            };

            send(
              sseEvent(
                "message_start",
                JSON.stringify({
                  type: "message_start",
                  message: {
                    id,
                    type: "message",
                    role: "assistant",
                    content: [],
                    model: body.model,
                    stop_reason: null,
                    stop_sequence: null,
                    usage: convertUsage(),
                  },
                }),
              ),
            );

            try {
              for await (const part of result.fullStream) {
                if (part.type === "text-delta") {
                  if (textBlock === null) {
                    textBlock = contentIndex++;
                    openBlocks.add(textBlock);
                    send(
                      sseEvent(
                        "content_block_start",
                        JSON.stringify({
                          type: "content_block_start",
                          index: textBlock,
                          content_block: { type: "text", text: "" },
                        }),
                      ),
                    );
                  }
                  send(
                    sseEvent(
                      "content_block_delta",
                      JSON.stringify({
                        type: "content_block_delta",
                        index: textBlock,
                        delta: { type: "text_delta", text: part.text },
                      }),
                    ),
                  );
                } else if (part.type === "tool-input-start") {
                  closeTextBlock();
                  const index = contentIndex++;
                  openBlocks.add(index);
                  streamedToolBlocks.set(part.id, index);
                  send(
                    sseEvent(
                      "content_block_start",
                      JSON.stringify({
                        type: "content_block_start",
                        index,
                        content_block: {
                          type: "tool_use",
                          id: part.id,
                          name: part.toolName,
                          input: {},
                        },
                      }),
                    ),
                  );
                } else if (part.type === "tool-input-delta") {
                  const index = streamedToolBlocks.get(part.id);
                  if (index !== undefined) {
                    send(
                      sseEvent(
                        "content_block_delta",
                        JSON.stringify({
                          type: "content_block_delta",
                          index,
                          delta: { type: "input_json_delta", partial_json: part.delta },
                        }),
                      ),
                    );
                  }
                } else if (part.type === "tool-call") {
                  const streamedIndex = streamedToolBlocks.get(part.toolCallId);
                  if (streamedIndex !== undefined) {
                    closeBlock(streamedIndex);
                    streamedToolBlocks.delete(part.toolCallId);
                    continue;
                  }
                  closeTextBlock();
                  const index = contentIndex++;
                  openBlocks.add(index);
                  send(
                    sseEvent(
                      "content_block_start",
                      JSON.stringify({
                        type: "content_block_start",
                        index,
                        content_block: {
                          type: "tool_use",
                          id: part.toolCallId,
                          name: part.toolName,
                          input: {},
                        },
                      }),
                    ),
                  );
                  send(
                    sseEvent(
                      "content_block_delta",
                      JSON.stringify({
                        type: "content_block_delta",
                        index,
                        delta: {
                          type: "input_json_delta",
                          partial_json:
                            typeof part.input === "string"
                              ? part.input
                              : JSON.stringify(part.input),
                        },
                      }),
                    ),
                  );
                  closeBlock(index);
                } else if (part.type === "error") {
                  closeOpenBlocks();
                  send(
                    sseEvent(
                      "error",
                      JSON.stringify({
                        type: "error",
                        error: {
                          type: "api_error",
                          message:
                            part.error instanceof Error ? part.error.message : String(part.error),
                        },
                      }),
                    ),
                  );
                  break;
                } else if (part.type === "finish") {
                  closeOpenBlocks();

                  const usage: MessageDeltaUsage = {
                    input_tokens: getUncachedInputTokens(part.totalUsage) ?? null,
                    output_tokens: part.totalUsage?.outputTokens ?? 0,
                    cache_creation_input_tokens:
                      part.totalUsage?.inputTokenDetails?.cacheWriteTokens ?? null,
                    cache_read_input_tokens:
                      part.totalUsage?.inputTokenDetails?.cacheReadTokens ?? null,
                    output_tokens_details:
                      part.totalUsage?.outputTokenDetails?.reasoningTokens == null
                        ? null
                        : { thinking_tokens: part.totalUsage.outputTokenDetails.reasoningTokens },
                    server_tool_use: null,
                  };
                  send(
                    sseEvent(
                      "message_delta",
                      JSON.stringify({
                        type: "message_delta",
                        delta: {
                          stop_reason: mapStopReason(part.rawFinishReason ?? part.finishReason),
                          stop_sequence:
                            part.rawFinishReason === "stop_sequence" &&
                            body.stop_sequences?.length === 1
                              ? body.stop_sequences[0]
                              : null,
                        },
                        usage,
                      }),
                    ),
                  );

                  send(sseEvent("message_stop", JSON.stringify({ type: "message_stop" })));
                }
              }
            } catch (error) {
              send(
                sseEvent(
                  "error",
                  JSON.stringify({
                    type: "error",
                    error: {
                      type: "api_error",
                      message: error instanceof Error ? error.message : String(error),
                    },
                  }),
                ),
              );
            }
            controller.close();
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
          },
        });
      }

      let result: Awaited<ReturnType<typeof generateText>>;
      try {
        result = await generateText({
          model,
          system,
          messages,
          ...params,
          providerOptions,
        });
      } catch (error) {
        if (isInvalidRequestError(error)) {
          throw new HTTPError({
            status: 400,
            message: error.message,
            data: { errorType: "invalid_request_error", format: "anthropic" },
          });
        }
        throw error;
      }
      const content: Array<
        | { type: "text"; text: string }
        | { type: "tool_use"; id: string; name: string; input: unknown }
      > = [];
      if (result.text) content.push({ type: "text", text: result.text });
      for (const toolCall of result.toolCalls) {
        content.push({
          type: "tool_use",
          id: toolCall.toolCallId,
          name: toolCall.toolName,
          input: toolCall.input,
        });
      }

      return {
        id: generateId("msg"),
        type: "message",
        role: "assistant",
        content,
        model: body.model,
        stop_reason: mapStopReason(result.rawFinishReason ?? result.finishReason),
        stop_sequence:
          result.rawFinishReason === "stop_sequence" && body.stop_sequences?.length === 1
            ? body.stop_sequences[0]
            : null,
        stop_details: null,
        container: null,
        usage: convertUsage(result.usage),
      };
    }),
  );
}
