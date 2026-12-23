import { LLMError, classifyKeyCheckError, readSseJson, refusedError, truncatedError, type KeyCheckResult, type LLMCallOptions, type LLMResult, type LLMUsage, type StreamHandlers, type ProviderTestKeyConfig } from "./types";

export interface OpenAICompatConfig {
  baseUrl: string;
  extraHeaders?: Record<string, string>;
  bodyTransform?: (body: any) => any;
  testModel: string;
  /** Some OpenAI-compatible providers reject `stream_options.include_usage` with
   *  HTTP 422 (Mistral) or silently ignore it (Cerebras). When false, this field
   *  is omitted from streaming requests for this provider. Default: true. */
  supportsStreamUsage?: boolean;
  /** Per-provider default max_tokens override — needed for reasoning models
   *  (DeepSeek reasoner) that legitimately produce 16K+ token outputs. */
  defaultMaxTokens?: number;
}

function headers(apiKey: string, extra?: Record<string, string>): HeadersInit {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    ...(extra ?? {}),
  };
}

async function readError(res: Response, providerId: string): Promise<LLMError> {
  // Surface Retry-After to the user for 429s — free-tier rate limits on Groq /
  // Cerebras / OpenRouter are common and a clear "retry in Ns" beats an opaque
  // "Rate limit exceeded". (Audit finding #61.)
  const retryAfter = res.headers.get("retry-after");
  const retryPrefix = res.status === 429 && retryAfter
    ? `Rate limit — retry in ${retryAfter}s. `
    : res.status === 429
      ? "Rate limit hit. "
      : "";
  // Record the throttle so the StatusBar can show a countdown to retry.
  if (res.status === 429) {
    const seconds = Number(retryAfter) || 60;
    try {
      // Avoid hard-importing to keep this fn synchronous-feeling; the lib is small.
      const { recordRateLimitHit } = await import("../quota-tracker");
      recordRateLimitHit(providerId, seconds);
    } catch {}
  }
  try {
    const body = await res.json();
    return new LLMError(retryPrefix + (body?.error?.message ?? body?.message ?? res.statusText), res.status, providerId);
  } catch {
    return new LLMError(retryPrefix + res.statusText, res.status, providerId);
  }
}

/** Throw when a choice's finish_reason means the text is incomplete/blocked. */
function checkFinish(reason: unknown, providerId: string): void {
  if (reason === "length") throw truncatedError(providerId);
  if (reason === "content_filter") throw refusedError(providerId, "content filter");
}

function toMessages(opts: LLMCallOptions) {
  const messages: { role: string; content: any }[] = [];
  if (opts.system) messages.push({ role: "system", content: opts.system });
  for (const m of opts.messages) {
    if (typeof m.content === "string") {
      messages.push({ role: m.role, content: m.content });
    } else {
      // OpenAI vision format: content is an array of { type: "text", text } | { type: "image_url", image_url: { url } }
      const parts = m.content.map((p) => {
        if (p.type === "text") return { type: "text", text: p.text };
        return {
          type: "image_url",
          image_url: { url: `data:${p.media_type};base64,${p.data}` },
        };
      });
      messages.push({ role: m.role, content: parts });
    }
  }
  return messages;
}

function toUsage(usage: any): LLMUsage | null {
  if (!usage) return null;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    input_tokens: Math.max(0, (usage.prompt_tokens ?? 0) - cached),
    output_tokens: usage.completion_tokens ?? 0,
    ...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
  };
}

export function makeOpenAICompatCall(cfg: OpenAICompatConfig, providerId: string) {
  return async function call(opts: LLMCallOptions): Promise<LLMResult> {
    const url = `${providerId === "custom" ? opts.baseUrl ?? cfg.baseUrl : cfg.baseUrl}/chat/completions`;
    let body: any = {
      model: opts.model,
      messages: toMessages(opts),
      max_tokens: opts.maxTokens ?? cfg.defaultMaxTokens ?? 2048,
      temperature: opts.temperature ?? 0.7,
    };
    if (cfg.bodyTransform) body = cfg.bodyTransform(body);
    const res = await fetch(url, {
      method: "POST",
      ...(providerId === "custom" ? { redirect: "error" as const } : {}),
      headers: headers(opts.apiKey, cfg.extraHeaders),
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (!res.ok) throw await readError(res, providerId);
    const json = await res.json();
    if (providerId === "custom" && (!json?.choices?.[0]?.message ||
      typeof json.choices[0].message.content !== "string")) {
      throw new LLMError("Custom endpoint did not return a Chat Completions response. Check the base URL and model.", undefined, providerId);
    }
    checkFinish(json?.choices?.[0]?.finish_reason, providerId);
    const text = json?.choices?.[0]?.message?.content ?? "";
    const usage = toUsage(json?.usage);
    return { text, usage, modelId: opts.model };
  };
}

export function makeOpenAICompatStream(cfg: OpenAICompatConfig, providerId: string) {
  return async function stream(opts: LLMCallOptions, handlers: StreamHandlers): Promise<LLMResult> {
    const url = `${providerId === "custom" ? opts.baseUrl ?? cfg.baseUrl : cfg.baseUrl}/chat/completions`;
    let body: any = {
      model: opts.model,
      messages: toMessages(opts),
      max_tokens: opts.maxTokens ?? cfg.defaultMaxTokens ?? 2048,
      temperature: opts.temperature ?? 0.7,
      stream: true,
    };
    // Mistral 422s on `stream_options`; opt-in per provider. (Audit finding #7.)
    if (cfg.supportsStreamUsage !== false) {
      body.stream_options = { include_usage: true };
    }
    if (cfg.bodyTransform) body = cfg.bodyTransform(body);
    const res = await fetch(url, {
      method: "POST",
      ...(providerId === "custom" ? { redirect: "error" as const } : {}),
      headers: headers(opts.apiKey, cfg.extraHeaders),
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (!res.ok) throw await readError(res, providerId);
    if (!res.body) throw new LLMError("Streaming response missing body", undefined, providerId);

    let full = "";
    let usage: LLMUsage | null = null;
    let finishReason: unknown = null;
    await readSseJson(res.body, (evt) => {
      // Mid-stream error events must surface as a real failure, not a
      // silently-truncated result. (Matches anthropic.ts error branch.)
      if (evt?.error) {
        throw new LLMError(evt.error?.message ?? "stream error", undefined, providerId);
      }
      const delta = evt?.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) {
        full += delta;
        handlers.onDelta?.(delta);
      }
      const fr = evt?.choices?.[0]?.finish_reason;
      if (fr) finishReason = fr;
      if (evt?.usage) {
        usage = toUsage(evt.usage);
        if (usage) handlers.onUsage?.(usage);
      }
    });
    checkFinish(finishReason, providerId);
    handlers.onDone?.(full);
    return { text: full, usage, modelId: opts.model };
  };
}

export function makeOpenAICompatTestKey(cfg: OpenAICompatConfig, providerId: string, providerName: string) {
  const call = makeOpenAICompatCall(cfg, providerId);
  return async function testKey(apiKey: string, config?: ProviderTestKeyConfig): Promise<KeyCheckResult> {
    const model = providerId === "custom" ? config?.model ?? cfg.testModel : cfg.testModel;
    try {
      await call({
        apiKey,
        model,
        messages: [{ role: "user", content: "ping" }],
        maxTokens: 4,
        baseUrl: providerId === "custom" ? config?.baseUrl : undefined,
      });
      return { ok: true, authenticated: true, modelId: model, message: "Verified — key works." };
    } catch (e) {
      return classifyKeyCheckError(e, providerName, model);
    }
  };
}
