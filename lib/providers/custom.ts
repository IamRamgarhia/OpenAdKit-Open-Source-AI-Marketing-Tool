import {
  makeOpenAICompatCall,
  makeOpenAICompatStream,
  makeOpenAICompatTestKey,
} from "./openai-compat";
import type { Provider, ProviderTestKeyConfig, KeyCheckResult, LLMCallOptions, LLMResult, StreamHandlers } from "./types";
import { LLMError } from "./types";
import { openaiBodyTransform } from "./openai-providers";

const CUSTOM_PROVIDER_ID = "custom";

/**
 * Validate a user-supplied OpenAI-compatible base URL.
 *
 * Credentials, query strings and fragments are rejected because the URL is
 * persisted in local settings and may be included in folder-sync snapshots.
 * Plain HTTP is allowed for local development hosts; hosted deployments
 * should use HTTPS (mixed-content blocking is browser-enforced, not inferred
 * here).
 */
export function normalizeCustomBaseUrl(value: string): string {
  const raw = value.trim();
  if (!raw) throw new Error("Custom provider URL is required.");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Custom provider URL must be a valid http(s) URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Custom provider URL must use http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Custom provider URL must not contain username or password.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Custom provider URL must not contain a query string or fragment.");
  }
  if (!parsed.hostname) throw new Error("Custom provider URL must include a host.");
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const loopback = host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
    if (!loopback) throw new Error("Custom provider URL must use HTTPS unless it targets localhost.");
  }
  // Users commonly paste either the API root or a complete endpoint. Keep a
  // single API root so the OpenAI-compatible adapter appends the path once.
  let path = parsed.pathname.replace(/\/+$/, "");
  if (/\/responses$/i.test(path)) {
    throw new Error("Custom provider supports Chat Completions only. Enter the API base URL (for example, https://api.example.com/v1).");
  }
  path = path.replace(/\/chat\/completions$/i, "");
  parsed.pathname = path || "/";
  return parsed.toString().replace(/\/$/, "");
}

function requiredBaseUrl(value: string | undefined): string {
  if (!value) throw new LLMError("Custom provider URL is required.", undefined, CUSTOM_PROVIDER_ID);
  try {
    return normalizeCustomBaseUrl(value);
  } catch (err) {
    throw new LLMError(err instanceof Error ? err.message : "Invalid custom provider URL.", undefined, CUSTOM_PROVIDER_ID);
  }
}

function requiredModel(value: string | undefined): string {
  const model = value?.trim();
  if (!model) throw new LLMError("Custom provider model is required.", undefined, CUSTOM_PROVIDER_ID);
  return model;
}

function customCall(opts: LLMCallOptions): Promise<LLMResult> {
  const baseUrl = requiredBaseUrl(opts.baseUrl);
  const model = requiredModel(opts.model);
  return makeOpenAICompatCall({ baseUrl, testModel: model, bodyTransform: openaiBodyTransform }, CUSTOM_PROVIDER_ID)({ ...opts, baseUrl, model });
}

function customStream(opts: LLMCallOptions, handlers: StreamHandlers): Promise<LLMResult> {
  const baseUrl = requiredBaseUrl(opts.baseUrl);
  const model = requiredModel(opts.model);
  // ponytail: unknown hosts may reject stream_options; enable usage only when
  // endpoint capabilities can be declared explicitly.
  return makeOpenAICompatStream({ baseUrl, testModel: model, bodyTransform: openaiBodyTransform, supportsStreamUsage: false }, CUSTOM_PROVIDER_ID)({ ...opts, baseUrl, model }, handlers);
}

async function customTestKey(apiKey: string, config?: ProviderTestKeyConfig): Promise<KeyCheckResult> {
  const model = config?.model?.trim() ?? "";
  if (!model) return { ok: false, authenticated: false, message: "Custom provider model is required." };
  let baseUrl: string;
  try {
    baseUrl = normalizeCustomBaseUrl(config?.baseUrl ?? "");
  } catch (err) {
    return { ok: false, authenticated: false, modelId: model, message: err instanceof Error ? err.message : "Invalid custom provider URL." };
  }
  const result = await makeOpenAICompatTestKey({ baseUrl, testModel: model, bodyTransform: openaiBodyTransform }, CUSTOM_PROVIDER_ID, "Custom provider")(apiKey, { baseUrl, model });
  if (result.status === 404) {
    return { ok: false, authenticated: false, status: 404, modelId: model, message: "Custom provider URL or model was not found (404). Check the API base URL and model. The key was not verified or saved." };
  }
  return result;
}

export const custom: Provider = {
  id: CUSTOM_PROVIDER_ID,
  name: "Custom OpenAI-compatible",
  category: "paid",
  description: "Use any OpenAI-compatible Chat Completions endpoint with your own URL, model and API key.",
  get_key_url: "https://platform.openai.com/docs/api-reference/chat",
  default_model: "",
  models: [],
  call: customCall,
  stream: customStream,
  testKey: customTestKey,
};
