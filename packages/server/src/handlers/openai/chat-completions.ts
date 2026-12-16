import { generateText, streamText } from "ai";
import { defineHandler } from "h3";
import type { H3 } from "h3";
import { HTTPError } from "h3";
import type { ChatCompletionCreateParamsBase } from "openai/resources/chat/completions";

import type { ServerContext } from "../../types";
import {
  buildChunk,
  buildCompletion,
  convertMessages,
  convertUsage,
  extractInstructions,
  isInvalidRequestError,
  convertParams,
  generateId,
  mapFinishReason,
  sseData,
  sseDone,
} from "../../utils";

type RequestBody = ChatCompletionCreateParamsBase & Record<string, unknown>;

export function registerChatCompletions(app: H3, context: ServerContext) {
  app.post(
    "/chat/completions",
    defineHandler(async (event) => {
      const body = (await event.req.json()) as RequestBody;
      if (!body.model || !body.messages) {
        throw new HTTPError({ status: 400, message: "Missing required fields: model, messages" });
      }

      const model = context.registry.languageModel(body.model as never);
      const { instructions, messages } = extractInstructions(convertMessages(body.messages));
      const params = convertParams(body);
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
        const id = generateId("chatcmpl");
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
        const streamChunk = (...args: Parameters<typeof buildChunk>) => {
          const chunk = buildChunk(...args);
          if (includeUsage) chunk.usage = null;
          if (includeObfuscation) chunk.obfuscation = generateId("obf");
          return chunk;
        };
        const includeUsage = body.stream_options?.include_usage === true;
        const includeObfuscation = body.stream_options?.include_obfuscation !== false;
        let toolCallIndex = 0;

        const stream = new ReadableStream({
          async start(controller) {
            controller.enqueue(
              encoder.encode(
                sseData(
                  JSON.stringify(streamChunk(id, body.model, { role: "assistant", content: "" })),
                ),
              ),
            );

            try {
              for await (const part of result.fullStream) {
                if (part.type === "text-delta") {
                  controller.enqueue(
                    encoder.encode(
                      sseData(JSON.stringify(streamChunk(id, body.model, { content: part.text }))),
                    ),
                  );
                } else if (part.type === "tool-call") {
                  controller.enqueue(
                    encoder.encode(
                      sseData(
                        JSON.stringify(
                          streamChunk(id, body.model, {
                            tool_calls: [
                              {
                                index: toolCallIndex++,
                                id: part.toolCallId,
                                type: "function",
                                function: {
                                  name: part.toolName,
                                  arguments:
                                    typeof part.input === "string"
                                      ? part.input
                                      : JSON.stringify(part.input),
                                },
                              },
                            ],
                          }),
                        ),
                      ),
                    ),
                  );
                } else if (part.type === "error") {
                  controller.enqueue(
                    encoder.encode(
                      sseData(
                        JSON.stringify({
                          error: {
                            message:
                              part.error instanceof Error ? part.error.message : String(part.error),
                            type: "server_error",
                            param: null,
                            code: null,
                          },
                        }),
                      ),
                    ),
                  );
                  break;
                } else if (part.type === "finish") {
                  controller.enqueue(
                    encoder.encode(
                      sseData(
                        JSON.stringify(
                          streamChunk(id, body.model, {}, mapFinishReason(part.finishReason)),
                        ),
                      ),
                    ),
                  );
                  if (includeUsage) {
                    const usageChunk = buildChunk(id, body.model, {});
                    usageChunk.choices = [];
                    usageChunk.usage = convertUsage(part.totalUsage);
                    controller.enqueue(encoder.encode(sseData(JSON.stringify(usageChunk))));
                  }
                }
              }
            } catch (error) {
              controller.enqueue(
                encoder.encode(
                  sseData(
                    JSON.stringify({
                      error: {
                        message: error instanceof Error ? error.message : String(error),
                        type: "server_error",
                        param: null,
                        code: null,
                      },
                    }),
                  ),
                ),
              );
            }

            controller.enqueue(encoder.encode(sseDone()));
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

      let result: Awaited<ReturnType<typeof generateText>>;
      try {
        result = await generateText({ model, instructions, messages, ...params, providerOptions });
      } catch (error) {
        if (isInvalidRequestError(error)) {
          throw new HTTPError({ status: 400, message: error.message });
        }
        throw error;
      }
      return buildCompletion(
        result.response.id ?? generateId("chatcmpl"),
        result.response.modelId ?? body.model,
        result.text,
        result.finishReason,
        result.usage,
        result.response.timestamp,
        result.toolCalls,
      );
    }),
  );
}
