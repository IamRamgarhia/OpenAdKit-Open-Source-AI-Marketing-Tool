import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { generate, resolveProvider } from "../../mcp/runtime";
import type { AiTool } from "../tools/registry";
import type { Provider } from "../providers/types";

const tool = {
  name: "cache-test",
  title: "Cache test",
  description: "",
  category: "generate",
  route: "/",
  input: {},
  buildPrompt: () => "Return JSON.",
  schema: z.object({ ok: z.string() }),
  maxTokens: 10,
  temperature: 0,
} as AiTool;

function provider(call: Provider["call"]): Provider {
  return {
    id: "groq",
    name: "Test",
    category: "free",
    description: "",
    get_key_url: "https://example.com",
    default_model: "test-model",
    models: [{ id: "test-model", label: "Test", pricing: { input_per_million_usd: 1, output_per_million_usd: 1 } }],
    testKey: async () => ({ ok: true, authenticated: true, message: "ok" }),
    call,
    stream: async () => ({ text: "", usage: null, modelId: "test-model" }),
  };
}

describe("MCP runtime usage accounting", () => {
  it("preserves optional cache counters across retry attempts", async () => {
    const call = vi.fn()
      .mockResolvedValueOnce({
        text: '{"wrong":true}',
        modelId: "test-model",
        usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 4, cache_creation_input_tokens: 3 },
      })
      .mockResolvedValueOnce({
        text: '{"ok":"yes"}',
        modelId: "test-model",
        usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 2 },
      });

    const result = await generate(tool, {}, { provider: provider(call), apiKey: "key", model: "test-model" }, {});
    expect(result.usage).toEqual({
      input_tokens: 15,
      output_tokens: 3,
      cache_read_input_tokens: 6,
      cache_creation_input_tokens: 3,
    });
  });

  it("keeps usage shape unchanged when provider reports no cache counters", async () => {
    const call = vi.fn().mockResolvedValue({
      text: '{"ok":"yes"}',
      modelId: "test-model",
      usage: { input_tokens: 10, output_tokens: 2 },
    });
    const result = await generate(tool, {}, { provider: provider(call), apiKey: "key", model: "test-model" }, {});
    expect(result.usage).toEqual({ input_tokens: 10, output_tokens: 2 });
  });
});

describe("MCP provider selection", () => {
  it("lists only environment-configurable providers in an invalid-provider error", () => {
    let message = "";
    try {
      resolveProvider({ OPENADKIT_PROVIDER: "custom" } as unknown as NodeJS.ProcessEnv);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('OPENADKIT_PROVIDER="custom" is not a known provider');
    expect(message).toContain("anthropic, openai, google, groq, cerebras, openrouter, together, deepseek, mistral");
    expect(message).not.toMatch(/mistral, custom|custom\.$/);
  });
});
