import { InMemoryCredentialStore, type Provider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

export type FrontModelConfig = {
  provider: string;
  apiKey?: string;
  providers?: Provider[];
};

export type FrontCompletionConfig = {
  provider: string;
  modelId: string;
  apiKey?: string;
  providers?: Provider[];
};

/** Creates an isolated in-memory model runtime that never reads or writes the user's `~/.pi`. */
export async function createFrontModelRuntime(config: FrontModelConfig): Promise<ModelRuntime> {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  for (const p of config.providers ?? []) runtime.registerNativeProvider(p);
  if (config.apiKey) await runtime.setRuntimeApiKey(config.provider, config.apiKey);
  return runtime;
}

/** Strips any in-memory API key from thrown errors while preserving the original error class when nothing matched. */
export function redactSecret(err: unknown, apiKey: string | undefined): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (apiKey && message.includes(apiKey)) return new Error(message.split(apiKey).join("[redacted]"));
  return err;
}

/** Single-turn Pi completion without tools, used by front-of-house helpers such as the bash safety classifier. */
export function frontCompletion(config: FrontCompletionConfig): (systemPrompt: string, message: string) => Promise<string> {
  let models: Promise<ModelRuntime> | null = null;
  return async (systemPrompt, message) => {
    try {
      const runtime = await (models ??= createFrontModelRuntime(config));
      const model = runtime.getModel(config.provider, config.modelId);
      if (!model) throw new Error(`pi has no model ${config.provider}/${config.modelId}`);
      const reply = await runtime.completeSimple(model, {
        systemPrompt,
        messages: [{ role: "user", content: message, timestamp: Date.now() }],
      });
      if (reply.stopReason === "error") {
        throw new Error(`the classifier request failed: ${reply.errorMessage ?? "unknown error"}`);
      }
      return reply.content
        .map((c) => (c.type === "text" ? c.text : ""))
        .join("")
        .trim();
    } catch (err) {
      throw redactSecret(err, config.apiKey);
    }
  };
}
