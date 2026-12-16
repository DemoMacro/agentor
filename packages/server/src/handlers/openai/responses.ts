import { generateText, streamText } from "ai";
import type { ModelMessage } from "ai";
import { defineHandler } from "h3";
import type { H3 } from "h3";
import { HTTPError } from "h3";
import type {
  EasyInputMessage,
  Response as OpenAIResponse,
  ResponseCreateParamsBase,
  ResponseFunctionToolCall,
  ResponseInputItem,
  ResponseInputContent,
  ResponseOutputItem,
  ResponseOutputMessage,
  ResponseOutputText,
  ResponseReasoningItem,
  ResponseUsage,
} from "openai/resources/responses/responses";

import type { ServerContext } from "../../types";
import {
  extractInstructions,
  generateId,
  isInvalidRequestError,
  sseEvent,
  toJsonSchema,
} from "../../utils";

type RequestBody = ResponseCreateParamsBase & Record<string, unknown>;

// --- Input Conversion ---

type UserContentPart = { type: "text"; text: string } | { type: "image"; image: URL | string };

function convertContentParts(parts: ResponseInputContent[]): UserContentPart[] {
  const result: UserContentPart[] = [];
  for (const part of parts) {
    if (part.type === "input_text") {
      result.push({ type: "text", text: part.text });
    } else if (part.type === "input_image" && part.image_url) {
      result.push({
        type: "image",
        image: part.image_url.startsWith("data:") ? part.image_url : new URL(part.image_url),
      });
    }
  }
  return result;
}

function toTextContent(
  content: string | Array<{ type?: string; text?: string; refusal?: string }>,
): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => part.text ?? part.refusal ?? "")
    .filter(Boolean)
    .join("\n");
}

function toUserContent(content: string | ResponseInputContent[]): string | UserContentPart[] {
  if (typeof content === "string") return content;
  const parts = convertContentParts(content);
  return parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts;
}

function convertResponseInput(input: string | ResponseInputItem[]): ModelMessage[] {
  if (typeof input === "string") {
    return [{ role: "user", content: input }];
  }

  const messages: ModelMessage[] = [];
  const toolNames = new Map<string, string>();
  let pendingToolCalls: Array<{
    type: "tool-call";
    toolCallId: string;
    toolName: string;
    input: unknown;
  }> = [];

  const flushToolCalls = () => {
    if (pendingToolCalls.length === 0) return;
    messages.push({ role: "assistant", content: pendingToolCalls });
    pendingToolCalls = [];
  };

  for (const item of input) {
    const type = "type" in item ? item.type : "message";

    if (type === "function_call") {
      const call = item as ResponseFunctionToolCall;
      if (!call.call_id || !call.name) {
        throw new HTTPError({ status: 400, message: "Function call requires call_id and name" });
      }
      let callInput: unknown;
      try {
        callInput = call.arguments ? JSON.parse(call.arguments) : {};
      } catch {
        throw new HTTPError({ status: 400, message: "Function call arguments must be valid JSON" });
      }
      toolNames.set(call.call_id, call.name);
      pendingToolCalls.push({
        type: "tool-call",
        toolCallId: call.call_id,
        toolName: call.name,
        input: callInput,
      });
      continue;
    }

    flushToolCalls();

    if (type === "message") {
      const msg = item as EasyInputMessage | ResponseInputItem.Message;

      if (msg.role === "system" || msg.role === "developer") {
        messages.push({ role: "system", content: toTextContent(msg.content) });
      } else if (msg.role === "user") {
        messages.push({ role: "user", content: toUserContent(msg.content) });
      } else if (msg.role === "assistant") {
        messages.push({ role: "assistant", content: toTextContent(msg.content) });
      }
    } else if (type === "reasoning") {
      const reasoning = item as ResponseReasoningItem;
      const content = reasoning.summary.map((part) => ({
        type: "reasoning" as const,
        text: part.text,
      }));
      if (content.length > 0) messages.push({ role: "assistant", content });
    } else if (type === "function_call_output") {
      const fc = item as ResponseInputItem.FunctionCallOutput;
      if (!fc.call_id) {
        throw new HTTPError({ status: 400, message: "Function call output requires call_id" });
      }
      const toolName = fc.name ?? toolNames.get(fc.call_id);
      if (!toolName) {
        throw new HTTPError({
          status: 400,
          message: "Function call output requires a preceding function_call",
        });
      }
      const output = typeof fc.output === "string" ? fc.output : JSON.stringify(fc.output);
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: fc.call_id,
            toolName,
            output: { type: "text", value: output },
          },
        ],
      });
    } else {
      throw new HTTPError({ status: 400, message: `Unsupported Responses input item: ${type}` });
    }
  }

  flushToolCalls();
  return messages;
}

// --- Param Conversion ---

function convertResponseParams(body: RequestBody): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  if (body.temperature != null) params.temperature = body.temperature;
  if (body.top_p != null) params.topP = body.top_p;
  if (body.max_output_tokens != null) params.maxOutputTokens = body.max_output_tokens;
  if (body.presence_penalty != null) params.presencePenalty = body.presence_penalty;
  if (body.frequency_penalty != null) params.frequencyPenalty = body.frequency_penalty;
  if (body.seed != null) params.seed = body.seed;

  if (body.tools?.length) {
    const tools: Record<string, unknown> = {};
    for (const t of body.tools) {
      if (t.type === "function" && "name" in t) {
        tools[t.name] = {
          description: t.description,
          inputSchema: toJsonSchema(t.parameters ?? {}),
          ...(t.strict === true ? { strict: true } : {}),
        };
      } else {
        throw new HTTPError({ status: 400, message: `Unsupported Responses tool type: ${t.type}` });
      }
    }
    params.tools = tools;
  }

  if (body.tool_choice != null) {
    const tc = body.tool_choice;
    if (typeof tc === "string") {
      params.toolChoice = tc;
    } else if (tc.type === "function" && "name" in tc) {
      params.toolChoice = { type: "tool", toolName: tc.name };
    } else {
      throw new HTTPError({
        status: 400,
        message: `Unsupported Responses tool_choice: ${tc.type}`,
      });
    }
  }

  return params;
}

// --- Response Builders ---

function buildResponseUsage(
  inputTokens?: number,
  outputTokens?: number,
  cachedTokens?: number,
  reasoningTokens?: number,
): ResponseUsage {
  const input = inputTokens ?? 0;
  const output = outputTokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: { cache_write_tokens: 0, cached_tokens: cachedTokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoningTokens ?? 0 },
    total_tokens: input + output,
  };
}

// The REST API sends `usage: null` until the response completes; the openai SDK type omits the field.
type StreamResponseBase = Omit<OpenAIResponse, "usage"> & { usage: ResponseUsage | null };

function buildResponseBase(id: string, body: RequestBody): StreamResponseBase {
  return {
    id,
    access_programs: null,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "in_progress",
    model: body.model ?? "",
    output: [],
    output_text: "",
    error: null,
    incomplete_details: null,
    completed_at: null,
    usage: null,
    instructions: body.instructions ?? null,
    metadata: body.metadata ?? null,
    parallel_tool_calls: body.parallel_tool_calls ?? true,
    temperature: body.temperature ?? null,
    tool_choice: body.tool_choice ?? "auto",
    tools: body.tools ?? [],
    top_p: body.top_p ?? null,
    ...(body.background !== undefined ? { background: body.background } : {}),
    ...(body.max_output_tokens !== undefined ? { max_output_tokens: body.max_output_tokens } : {}),
    ...(body.max_tool_calls !== undefined ? { max_tool_calls: body.max_tool_calls } : {}),
    ...(body.conversation !== undefined
      ? {
          conversation:
            typeof body.conversation === "string" ? { id: body.conversation } : body.conversation,
        }
      : {}),
    ...(body.prompt_cache_retention !== undefined
      ? { prompt_cache_retention: body.prompt_cache_retention }
      : {}),
    ...(body.safety_identifier !== undefined ? { safety_identifier: body.safety_identifier } : {}),
    ...(body.previous_response_id !== undefined
      ? { previous_response_id: body.previous_response_id }
      : {}),
    ...(body.prompt_cache_key !== undefined ? { prompt_cache_key: body.prompt_cache_key } : {}),
    ...(body.reasoning !== undefined ? { reasoning: body.reasoning } : {}),
    ...(body.service_tier !== undefined ? { service_tier: body.service_tier } : {}),
    ...(body.text !== undefined ? { text: body.text } : {}),
    ...(body.top_logprobs !== undefined ? { top_logprobs: body.top_logprobs } : {}),
    ...(body.truncation !== undefined ? { truncation: body.truncation } : {}),
    ...(body.user !== undefined ? { user: body.user } : {}),
  };
}

function buildOutputText(text: string): ResponseOutputText {
  return { type: "output_text", text, annotations: [], logprobs: [] };
}

function buildOutputMessage(
  id: string,
  content: ResponseOutputText[],
  status: ResponseOutputMessage["status"] = "completed",
): ResponseOutputMessage {
  return { type: "message", id, role: "assistant", content, status };
}

function buildFunctionToolCall(
  id: string,
  callId: string,
  name: string,
  args: string,
  status: ResponseFunctionToolCall["status"],
): ResponseFunctionToolCall {
  return { type: "function_call", id, call_id: callId, name, arguments: args, status };
}

function mapResponseStatus(
  finishReason: string | undefined,
): "completed" | "incomplete" | "failed" {
  if (finishReason === "length" || finishReason === "content-filter") return "incomplete";
  if (finishReason === "error") return "failed";
  return "completed";
}

function buildIncompleteDetails(
  finishReason: string | undefined,
): OpenAIResponse["incomplete_details"] {
  if (finishReason === "length") return { reason: "max_output_tokens" };
  if (finishReason === "content-filter") return { reason: "content_filter" };
  return null;
}

// --- Route ---

export function registerResponses(app: H3, context: ServerContext) {
  app.post(
    "/responses",
    defineHandler(async (event) => {
      const body = (await event.req.json()) as RequestBody;
      if (!body.model) {
        throw new HTTPError({ status: 400, message: "Missing required field: model" });
      }

      const model = context.registry.languageModel(body.model as never);
      const input = body.input ?? "";
      const { instructions, messages } = extractInstructions(
        convertResponseInput(input),
        typeof body.instructions === "string" ? body.instructions : undefined,
      );
      const params = convertResponseParams(body);
      const providerOptions = body.providerOptions as Parameters<
        typeof generateText
      >[0]["providerOptions"];

      if (!instructions && messages.length === 0) {
        throw new HTTPError({
          status: 400,
          message: "Prompt must contain instructions or messages",
        });
      }

      if (body.stream) {
        const id = generateId("resp");
        let result: ReturnType<typeof streamText>;
        try {
          result = streamText({ model, instructions, messages, ...params, providerOptions });
        } catch (error) {
          if (isInvalidRequestError(error)) {
            throw new HTTPError({ status: 400, message: error.message });
          }
          throw error;
        }
        const encoder = new TextEncoder();
        let seq = -1;
        const nextSeq = () => ++seq;

        const stream = new ReadableStream({
          async start(controller) {
            const send = (event: { type: string } & Record<string, unknown>) =>
              controller.enqueue(encoder.encode(sseEvent(event.type, JSON.stringify(event))));

            const baseResp = buildResponseBase(id, body);

            send({
              type: "response.created",
              response: baseResp,
              sequence_number: nextSeq(),
            });
            send({
              type: "response.in_progress",
              response: { ...baseResp, status: "in_progress" },
              sequence_number: nextSeq(),
            });

            const outputItems: ResponseOutputItem[] = [];
            let outputText = "";
            // Text and tool calls are separate output items. The open text item is tracked
            // so interleaved parts never reuse an output index or item id.
            let textItem: { index: number; id: string; text: string } | null = null;

            const openTextItem = () => {
              const item = { index: outputItems.length, id: generateId("msg"), text: "" };
              textItem = item;
              send({
                type: "response.output_item.added",
                output_index: item.index,
                item: buildOutputMessage(item.id, [], "in_progress"),
                sequence_number: nextSeq(),
              });
              send({
                type: "response.content_part.added",
                output_index: item.index,
                content_index: 0,
                item_id: item.id,
                part: buildOutputText(""),
                sequence_number: nextSeq(),
              });
              return item;
            };

            const closeTextItem = () => {
              if (!textItem) return;
              const { index, id: itemId, text } = textItem;
              textItem = null;
              send({
                type: "response.output_text.done",
                output_index: index,
                content_index: 0,
                item_id: itemId,
                text,
                logprobs: [],
                sequence_number: nextSeq(),
              });
              send({
                type: "response.content_part.done",
                output_index: index,
                content_index: 0,
                item_id: itemId,
                part: buildOutputText(text),
                sequence_number: nextSeq(),
              });
              const item = buildOutputMessage(itemId, [buildOutputText(text)], "completed");
              send({
                type: "response.output_item.done",
                output_index: index,
                item,
                sequence_number: nextSeq(),
              });
              outputItems.push(item);
            };

            const fail = (error: unknown) => {
              closeTextItem();
              const statusCode =
                typeof error === "object" && error !== null && "statusCode" in error
                  ? error.statusCode
                  : undefined;
              send({
                type: "response.failed",
                response: {
                  ...baseResp,
                  status: "failed",
                  output: outputItems,
                  error: {
                    code:
                      statusCode === 429
                        ? "rate_limit_exceeded"
                        : statusCode === 400
                          ? "invalid_prompt"
                          : "server_error",
                    message: error instanceof Error ? error.message : String(error),
                  },
                },
                sequence_number: nextSeq(),
              });
            };

            try {
              for await (const part of result.fullStream) {
                if (part.type === "text-delta") {
                  const item = textItem ?? openTextItem();
                  item.text += part.text;
                  outputText += part.text;
                  send({
                    type: "response.output_text.delta",
                    output_index: item.index,
                    content_index: 0,
                    item_id: item.id,
                    delta: part.text,
                    logprobs: [],
                    sequence_number: nextSeq(),
                  });
                } else if (part.type === "tool-call") {
                  closeTextItem();

                  const fcId = generateId("fc");
                  const args =
                    typeof part.input === "string" ? part.input : JSON.stringify(part.input);
                  const outputIndex = outputItems.length;

                  send({
                    type: "response.output_item.added",
                    output_index: outputIndex,
                    item: buildFunctionToolCall(
                      fcId,
                      part.toolCallId,
                      part.toolName,
                      "",
                      "in_progress",
                    ),
                    sequence_number: nextSeq(),
                  });
                  send({
                    type: "response.function_call_arguments.delta",
                    output_index: outputIndex,
                    item_id: fcId,
                    delta: args,
                    sequence_number: nextSeq(),
                  });
                  send({
                    type: "response.function_call_arguments.done",
                    output_index: outputIndex,
                    item_id: fcId,
                    arguments: args,
                    sequence_number: nextSeq(),
                  });
                  const fcItem = buildFunctionToolCall(
                    fcId,
                    part.toolCallId,
                    part.toolName,
                    args,
                    "completed",
                  );
                  send({
                    type: "response.output_item.done",
                    output_index: outputIndex,
                    item: fcItem,
                    sequence_number: nextSeq(),
                  });
                  outputItems.push(fcItem);
                } else if (part.type === "error") {
                  fail(part.error);
                  break;
                } else if (part.type === "finish") {
                  closeTextItem();

                  const status = mapResponseStatus(part.finishReason);
                  if (status === "failed") {
                    fail(new Error("Model response failed"));
                    break;
                  }
                  const usage = part.totalUsage;
                  const completedResp: OpenAIResponse = {
                    ...baseResp,
                    status,
                    output: outputItems,
                    output_text: outputText,
                    incomplete_details: buildIncompleteDetails(part.finishReason),
                    usage: buildResponseUsage(
                      usage?.inputTokens,
                      usage?.outputTokens,
                      usage?.inputTokenDetails?.cacheReadTokens,
                      usage?.outputTokenDetails?.reasoningTokens,
                    ),
                    completed_at: status === "completed" ? Math.floor(Date.now() / 1000) : null,
                  };

                  send({
                    type: status === "incomplete" ? "response.incomplete" : "response.completed",
                    response: completedResp,
                    sequence_number: nextSeq(),
                  });
                }
              }
            } catch (error) {
              fail(error);
            }
            controller.close();
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      }

      // Non-streaming
      let aiResult: Awaited<ReturnType<typeof generateText>>;
      try {
        aiResult = await generateText({
          model,
          instructions,
          messages,
          ...params,
          providerOptions,
        });
      } catch (error) {
        if (isInvalidRequestError(error)) {
          throw new HTTPError({ status: 400, message: error.message });
        }
        throw error;
      }
      const id = generateId("resp");
      const msgId = generateId("msg");
      const outputItems: ResponseOutputItem[] = [];
      let outputText = aiResult.text;

      if (aiResult.text) {
        outputItems.push(buildOutputMessage(msgId, [buildOutputText(aiResult.text)], "completed"));
      }

      for (const tc of aiResult.toolCalls) {
        const fcId = generateId("fc");
        const args = typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input);
        outputItems.push(
          buildFunctionToolCall(fcId, tc.toolCallId, tc.toolName, args, "completed"),
        );
      }

      const usage = aiResult.usage;
      const status = mapResponseStatus(aiResult.finishReason);
      const response: OpenAIResponse = {
        ...buildResponseBase(id, body),
        status,
        output: outputItems,
        error:
          status === "failed" ? { code: "server_error", message: "Model response failed" } : null,
        incomplete_details: buildIncompleteDetails(aiResult.finishReason),
        output_text: outputText,
        usage: buildResponseUsage(
          usage?.inputTokens,
          usage?.outputTokens,
          usage?.inputTokenDetails?.cacheReadTokens,
          usage?.outputTokenDetails?.reasoningTokens,
        ),
        completed_at: status === "completed" ? Math.floor(Date.now() / 1000) : null,
      };

      return response;
    }),
  );
}
