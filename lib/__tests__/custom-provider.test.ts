import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { custom, normalizeCustomBaseUrl } from "../providers/custom";
import { llmCall, llmStream, verifyApiKey } from "../llm";
import { getProviderBaseUrl, getProvidersWithKeys, hasAnyKeyConfigured, setActiveModelId, setActiveProviderId, setProviderBaseUrl, setProviderKey } from "../settings";
import { installBrowserShim, removeBrowserShim } from "./helpers/browser-shim";

vi.mock("../budget", () => ({ assertWithinBudget: vi.fn(async () => undefined) }));

const baseUrl = "https://gateway.example/api/v1";
const opts = { baseUrl, apiKey: "custom-secret", model: "my-model", messages: [{ role: "user" as const, content: "Hello" }] };
const completion = { choices: [{ message: { content: "Hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 2 } };

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function sse(text: string) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      // Split through JSON boundaries so the test exercises stream buffering.
      for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

function mockFetch(response: () => Response) {
  const fetch = vi.fn(async () => response());
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function request(fetch: ReturnType<typeof mockFetch>, index = 0) {
  const [url, init] = fetch.mock.calls[index] as unknown as [string, RequestInit];
  return { url, init, body: JSON.parse(String(init.body)) };
}

beforeEach(() => installBrowserShim());
afterEach(() => {
  vi.unstubAllGlobals();
  removeBrowserShim();
});

describe("custom provider URL", () => {
  it("normalizes API roots, pasted endpoints and loopback URLs", () => {
    for (const value of [baseUrl, `${baseUrl}///`, ` ${baseUrl}/chat/completions `]) {
      expect(normalizeCustomBaseUrl(value)).toBe(baseUrl);
    }
    expect(normalizeCustomBaseUrl("http://localhost:1234/v1/")).toBe("http://localhost:1234/v1");
    expect(normalizeCustomBaseUrl("http://127.0.0.1:1234/v1")).toBe("http://127.0.0.1:1234/v1");
    expect(normalizeCustomBaseUrl("http://[::1]:1234/v1")).toBe("http://[::1]:1234/v1");
  });

  it("rejects malformed URLs, embedded secrets, query strings and remote HTTP before fetch", async () => {
    const fetch = mockFetch(() => json(completion));
    for (const value of ["", "invalid", "ftp://gateway.example", "https://key:secret@gateway.example", `${baseUrl}?key=secret`, `${baseUrl}#secret`, "http://gateway.example/v1"]) {
      expect(() => normalizeCustomBaseUrl(value), value).toThrow();
      expect(() => custom.call({ ...opts, baseUrl: value })).toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("custom Chat Completions adapter", () => {
  it("sends the configured URL, model, auth, system prompt and signal; maps usage", async () => {
    const fetch = mockFetch(() => json(completion));
    const signal = new AbortController().signal;
    const result = await custom.call({ ...opts, baseUrl: `${baseUrl}/`, model: " deployment/model ", system: "Be concise", maxTokens: 400, temperature: 0.2, signal });
    const { url, init, body } = request(fetch);
    expect(url).toBe(`${baseUrl}/chat/completions`);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer custom-secret");
    expect(init.signal).toBe(signal);
    expect(body).toEqual({ model: "deployment/model", messages: [{ role: "system", content: "Be concise" }, { role: "user", content: "Hello" }], max_tokens: 400, temperature: 0.2 });
    expect(result).toEqual({ text: "Hi", usage: { input_tokens: 7, output_tokens: 2 }, modelId: "deployment/model" });
  });

  it("streams split deltas and usage from the final event without a blank line", async () => {
    const fetch = mockFetch(() => sse('data: {"choices":[{"delta":{"content":"Olá "}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"mundo"},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":3}}'));
    const handlers = { onDelta: vi.fn(), onUsage: vi.fn(), onDone: vi.fn() };
    const result = await custom.stream(opts, handlers);
    expect(request(fetch).body).toMatchObject({ model: "my-model", stream: true });
    expect(request(fetch).body.stream_options).toBeUndefined();
    expect(result).toEqual({ text: "Olá mundo", usage: { input_tokens: 9, output_tokens: 3 }, modelId: "my-model" });
    expect(handlers.onDelta.mock.calls).toEqual([["Olá "], ["mundo"]]);
    expect(handlers.onUsage).toHaveBeenCalledWith(result.usage);
    expect(handlers.onDone).toHaveBeenCalledWith("Olá mundo");
  });

  it("surfaces output truncation in calls and streams", async () => {
    mockFetch(() => json({ choices: [{ message: { content: "partial" }, finish_reason: "length" }] }));
    await expect(custom.call(opts)).rejects.toMatchObject({ providerId: "custom", code: "truncated" });
    mockFetch(() => sse('data: {"choices":[{"delta":{"content":"partial"},"finish_reason":"length"}]}\n\n'));
    const onDone = vi.fn();
    await expect(custom.stream(opts, { onDone })).rejects.toMatchObject({ providerId: "custom", code: "truncated" });
    expect(onDone).not.toHaveBeenCalled();
  });

  it("surfaces HTTP and mid-stream provider errors", async () => {
    mockFetch(() => json({ error: { message: "Deployment unavailable" } }, 503));
    await expect(custom.call(opts)).rejects.toMatchObject({ status: 503, providerId: "custom", message: "Deployment unavailable" });
    mockFetch(() => sse('data: {"error":{"message":"Generation failed"}}\n\n'));
    await expect(custom.stream(opts, {})).rejects.toMatchObject({ providerId: "custom", message: "Generation failed" });
  });
});

describe("custom provider configuration", () => {
  it("verifies unsaved URL and model without overwriting saved settings", async () => {
    setProviderBaseUrl("custom", "https://saved.example/v1");
    setActiveModelId("custom", "saved-model");
    const fetch = mockFetch(() => json(completion));
    const result = await verifyApiKey("new-key", "custom", { baseUrl: `${baseUrl}/`, model: "new-model" });
    expect(result).toMatchObject({ ok: true, authenticated: true, modelId: "new-model" });
    expect(request(fetch).url).toBe(`${baseUrl}/chat/completions`);
    expect(request(fetch).body).toMatchObject({ model: "new-model", max_tokens: 4 });
    expect(new Headers(request(fetch).init.headers).get("Authorization")).toBe("Bearer new-key");
    expect(getProviderBaseUrl("custom")).toBe("https://saved.example/v1");
  });

  it("rejects unauthorized keys but preserves authenticated rate-limited keys", async () => {
    mockFetch(() => json({ error: { message: "Unauthorized" } }, 401));
    expect(await verifyApiKey("key", "custom", { baseUrl, model: "my-model" })).toMatchObject({ ok: false, authenticated: false, status: 401 });
    mockFetch(() => json({ error: { message: "Rate limit" } }, 429));
    expect(await verifyApiKey("key", "custom", { baseUrl, model: "my-model" })).toMatchObject({ ok: true, authenticated: true, status: 429 });
  });

  it("does not claim a custom endpoint 404 proves a valid key or catalog bug", async () => {
    mockFetch(() => json({ error: { message: "Not found" } }, 404));
    const result = await verifyApiKey("key", "custom", { baseUrl, model: "my-model" });
    expect(result).toMatchObject({ ok: false, authenticated: false, status: 404 });
    expect(result.message).toMatch(/URL|endpoint/i);
    expect(result.message).toMatch(/model/i);
    expect(result.message).not.toMatch(/catalog problem|key looks valid/i);
  });

  it("does not verify an unrelated JSON endpoint as a working completion", async () => {
    mockFetch(() => json({ status: "ok" }));
    expect(await verifyApiKey("key", "custom", { baseUrl, model: "my-model" }))
      .toMatchObject({ ok: false, authenticated: false });
  });

  it("includes short opaque custom keys in configured providers", () => {
    setProviderKey("custom", "abc123");
    expect(hasAnyKeyConfigured()).toBe(true);
    expect(getProvidersWithKeys()).toContain("custom");
    setProviderKey("custom", "   ");
    expect(getProvidersWithKeys()).not.toContain("custom");
  });

  it("uses saved custom URL, key and model for llmCall and llmStream", async () => {
    setActiveProviderId("custom");
    setProviderBaseUrl("custom", baseUrl);
    setProviderKey("custom", "saved-key");
    setActiveModelId("custom", "saved-model");
    const fetch = mockFetch(() => json(completion));
    const result = await llmCall({ messages: opts.messages });
    expect(result).toMatchObject({ providerId: "custom", modelId: "saved-model", text: "Hi" });
    expect(request(fetch).url).toBe(`${baseUrl}/chat/completions`);
    expect(request(fetch).body.model).toBe("saved-model");
    expect(new Headers(request(fetch).init.headers).get("Authorization")).toBe("Bearer saved-key");
    const streamFetch = mockFetch(() => sse('data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\n'));
    expect(await llmStream({ messages: opts.messages }, {})).toMatchObject({ providerId: "custom", modelId: "saved-model", text: "Hi" });
    expect(request(streamFetch).url).toBe(`${baseUrl}/chat/completions`);
    expect(request(streamFetch).body.model).toBe("saved-model");
  });
});
