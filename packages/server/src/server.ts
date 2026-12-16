import { H3, HTTPError, onError, serve } from "h3";
import { createStorage } from "unstorage";

import type { ServerContext, ServerOptions } from "./types";

export interface ServerInstance {
  app: H3;
  listen(port?: number, hostname?: string): Promise<void>;
}

export function createServer(options: ServerOptions): ServerInstance {
  const app = new H3();
  const context: ServerContext = {
    registry: options.registry,
    models: options.models,
    fetch: options.fetch,
    storage: options.storage ?? createStorage(),
  };

  app.use(
    onError((error, event) => {
      if (error instanceof HTTPError) {
        event.res.status = error.status;
        const data = error.data as Record<string, unknown> | undefined;
        const isAnthropic =
          data?.format === "anthropic" || event.url.pathname.startsWith("/v1/messages");
        const errorType =
          (data?.errorType as string) ??
          (error.status >= 500
            ? isAnthropic
              ? "api_error"
              : "server_error"
            : "invalid_request_error");
        if (isAnthropic) {
          return { type: "error", error: { type: errorType, message: error.message } };
        }

        return {
          error: { message: error.message, type: errorType, param: null, code: null },
        };
      }
      event.res.status = 500;
      const err = error as unknown;
      const message = err instanceof Error ? err.message : String(err);
      if (event.url.pathname.startsWith("/v1/messages")) {
        return { type: "error", error: { type: "api_error", message } };
      }
      return {
        error: { message, type: "server_error", param: null, code: null },
      };
    }),
  );

  for (const handler of options.handlers) {
    const sub = new H3();
    handler.register(sub, context);
    app.use(handler.path, sub);
  }

  return {
    app,
    async listen(port = 3000, hostname = "localhost") {
      serve(app, { port, hostname });
    },
  };
}
