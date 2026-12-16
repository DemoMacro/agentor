import type { ModelInfo } from "@anthropic-ai/sdk/resources/models";
import { defineHandler } from "h3";
import type { H3 } from "h3";

import type { ServerContext } from "../../types";

export function registerModels(app: H3, context: ServerContext) {
  app.get(
    "/models",
    defineHandler(() => {
      const models = context.models ?? [];
      const data: ModelInfo[] = models.map((m) => {
        const cfg = typeof m === "string" ? { id: m } : m;
        return {
          id: cfg.id,
          type: "model" as const,
          display_name: cfg.display_name ?? cfg.id,
          created_at: new Date((cfg.created ?? 0) * 1000).toISOString(),
          deprecated_at: null,
          lifecycle: cfg.lifecycle ?? "active",
          line: null,
          capabilities: null,
          max_input_tokens: null,
          max_tokens: null,
          retires_at: null,
        };
      });
      const ids = models.map((m) => (typeof m === "string" ? m : m.id));
      return {
        data,
        has_more: false,
        first_id: ids[0] ?? null,
        last_id: ids[ids.length - 1] ?? null,
      };
    }),
  );
}
