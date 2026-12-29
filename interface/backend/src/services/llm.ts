/**
 * LLM Provider Abstraction.
 *
 * Unified interface for Ollama (local) and OpenRouter (cloud) LLM providers.
 * Handles chat completions with streaming, model listing, and embeddings.
 */

import type { ModelInfo, LLMProviderType } from "../../../shared/types.js";
import OpenAI from "openai";
import { settings } from "../config.js";

/* ─── Provider Interface ─── */

/** Callback for streaming token chunks. */
export type StreamCallback = (chunk: string) => void;

/** Callback for streaming thinking/reasoning chunks. */
export type ThinkingCallback = (chunk: string) => void;

/** Options for a chat completion request. */
export interface ChatCompletionOptions {
  messages: ReadonlyArray<{
    role: string;
    content: string | any[];
    tool_calls?: any[];
    tool_call_id?: string;
    name?: string;
    cache_control?: { type: "ephemeral" };
  }>;
  model?: string;
  maxTokens?: number;
  /** Per-task reasoning policy. Mechanical extraction should disable it. */
  reasoning?: {
    enabled?: boolean;
    effort?: "max" | "xhigh" | "high" | "medium" | "low" | "minimal" | "none";
    max_tokens?: number;
    exclude?: boolean;
  };
  /** OpenAI-compatible response_format payload. */
  responseFormat?: Record<string, unknown>;
  temperature?: number;
  tools?: any[];
  apiKey?: string;
  onToken?: StreamCallback;
  onThinking?: ThinkingCallback;
  onUsage?: (usage: ChatCompletionResult["usage"]) => void;
  signal?: AbortSignal;
}

/** Result of a chat completion. */
export interface ChatCompletionResult {
  content: string;
  thinking?: string;
  tool_calls?: any[];
  finishReason?: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

/** The provider opened a stream but produced no bytes before its liveness limit. */
export class ProviderReadTimeoutError extends Error {
  readonly silenceMs: number;

  constructor(silenceMs: number) {
    super(
      `OpenRouter produced no stream data for ${Math.round(silenceMs / 1000)} seconds.`,
    );
    this.name = "ProviderReadTimeoutError";
    this.silenceMs = silenceMs;
  }
}

/** Abstract LLM provider interface. */
interface LLMProvider {
  readonly type: LLMProviderType;
  chat(options: ChatCompletionOptions): Promise<ChatCompletionResult>;
  listModels(apiKey?: string): Promise<ModelInfo[]>;
  getEmbedding(
    text: string,
    model?: string,
    signal?: AbortSignal,
  ): Promise<number[]>;
}

/* ─── Ollama Provider ─── */

class OllamaProvider implements LLMProvider {
  readonly type: LLMProviderType = "ollama";
  #baseUrl: string;

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl.replace(/\/$/, "");
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const config = settings.getLLMConfig();
    let model = options.model ?? config.model;
    if (model.startsWith("ollama:")) model = model.substring(7);

    const buildBody = (includeTools: boolean) => {
      const body: any = {
        model,
        messages: options.messages,
        stream: true,
        options: {
          num_ctx: 32000, // Larger context improves tool calling reliability
        },
      };
      if (includeTools && options.tools && options.tools.length > 0) {
        body.tools = options.tools;
      }
      return body;
    };

    const initialBody = buildBody(true);
    const fs = await import("fs");
    fs.writeFileSync(
      "/tmp/ollama_req.json",
      JSON.stringify(initialBody, null, 2),
    );

    let response = await fetch(`${this.#baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(initialBody),
      signal: options.signal,
    });

    // Handle models that don't support tools with a fallback retry
    if (response.status === 400) {
      const errorData = (await response.json().catch(() => ({}))) as any;
      if (
        errorData.error &&
        typeof errorData.error === "string" &&
        errorData.error.includes("does not support tools")
      ) {
        console.warn(
          `[LLM] Model '${model}' does not support tools. Retrying without tools.`,
        );

        response = await fetch(`${this.#baseUrl}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildBody(false)),
          signal: options.signal,
        });
      }
    }

    if (!response.ok) {
      throw new Error(
        `Ollama chat failed: ${response.status} ${response.statusText}`,
      );
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Ollama: No response body reader available");
    }

    const decoder = new TextDecoder();
    let fullContent = "";
    let toolCalls: any[] | undefined = undefined;
    let promptTokens = 0;
    let completionTokens = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      const chunk = decoder.decode(value, { stream: true });
      const lines = chunk.split("\n").filter((l) => l.trim());

      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as {
            message?: { content?: string; tool_calls?: any[] };
            done?: boolean;
            prompt_eval_count?: number;
            eval_count?: number;
          };

          if (parsed.message?.content) {
            fullContent += parsed.message.content;
            options.onToken?.(parsed.message.content);
          }

          if (parsed.message?.tool_calls) {
            // Ollama native format: {function: {name, arguments: OBJECT}}
            // Normalize to add id/type but keep arguments as-is (chat.ts handles both)
            toolCalls = parsed.message.tool_calls.map((tc: any, i: number) => ({
              id: tc.id ?? `ollama_call_${Date.now()}_${i}`,
              type: tc.type ?? "function",
              function: {
                name: tc.function?.name ?? tc.name,
                arguments: tc.function?.arguments ?? {},
              },
            }));
          }

          if (parsed.done) {
            promptTokens = parsed.prompt_eval_count ?? 0;
            completionTokens = parsed.eval_count ?? 0;
            options.onUsage?.({
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            });
          }
        } catch {
          // Skip malformed JSON lines
        }
      }
    }

    // Fallback: if model output tool calls as text, extract them
    if (!toolCalls && options.tools && options.tools.length > 0) {
      const extracted = OllamaProvider.extractToolCallsFromContent(fullContent);
      if (extracted) {
        console.log(
          `[LLM] Extracted ${extracted.length} tool call(s) from content text for model '${model}'`,
        );
        toolCalls = extracted;
        // Clear content since it was actually a tool call, not a response
        fullContent = "";
      }
    }

    return {
      content: fullContent,
      tool_calls: toolCalls,
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    };
  }

  /**
   * Some models accept tools but output calls as JSON/XML text
   * instead of using the structured tool_calls field. Detect and extract.
   */
  static extractToolCallsFromContent(content: string): any[] | undefined {
    if (!content) return undefined;
    const trimmed = content.trim();

    // Pattern 1: {"tool_name": "...", "input": {...}}  (nemotron style)
    // Pattern 2: {"name": "...", "arguments": {...}}
    // Pattern 3: ```json\n{...}\n```
    let jsonStr = trimmed;

    // Strip markdown code fences
    const fenceMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
    if (fenceMatch) {
      jsonStr = fenceMatch[1]!.trim();
    }

    // Only try parsing if it looks like JSON
    if (jsonStr.startsWith("{") || jsonStr.startsWith("[")) {
      try {
        const parsed = JSON.parse(jsonStr);

        // Pattern 1: nemotron style
        if (
          parsed.tool_name &&
          (parsed.input || parsed.parameters || parsed.arguments)
        ) {
          return [
            {
              id: `call_${Date.now()}`,
              type: "function",
              function: {
                name: parsed.tool_name,
                arguments: JSON.stringify(
                  parsed.input ?? parsed.parameters ?? parsed.arguments ?? {},
                ),
              },
            },
          ];
        }

        // Pattern 2: OpenAI-ish style
        if (parsed.name && (parsed.arguments || parsed.parameters)) {
          return [
            {
              id: `call_${Date.now()}`,
              type: "function",
              function: {
                name: parsed.name,
                arguments: JSON.stringify(
                  parsed.arguments ?? parsed.parameters ?? {},
                ),
              },
            },
          ];
        }

        // Pattern 3: Array of tool calls
        if (Array.isArray(parsed)) {
          const calls = parsed
            .filter((t: any) => t.tool_name || t.name || t.function?.name)
            .map((t: any, i: number) => ({
              id: `call_${Date.now()}_${i}`,
              type: "function",
              function: {
                name: t.tool_name ?? t.name ?? t.function?.name,
                arguments: JSON.stringify(
                  t.input ??
                    t.arguments ??
                    t.parameters ??
                    t.function?.arguments ??
                    {},
                ),
              },
            }));
          if (calls.length > 0) return calls;
        }
      } catch {
        // Not valid JSON — proceed to check for XML
      }
    }

    // Pattern 4: MiniMax XML style <minimax:tool_call name="..." id="...">...</minimax:tool_call>
    const xmlMatch = trimmed.match(
      /<minimax:tool_call\s+name="([^"]+)"\s*(?:id="([^"]+)")?>(.*?)<\/minimax:tool_call>/s,
    );
    if (xmlMatch) {
      return [
        {
          id: xmlMatch[2] || `call_${Date.now()}`,
          type: "function",
          function: {
            name: xmlMatch[1],
            arguments: xmlMatch[3].trim(),
          },
        },
      ];
    }

    return undefined;
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const response = await fetch(`${this.#baseUrl}/api/tags`);
      if (!response.ok) return [];

      const data = (await response.json()) as {
        models?: Array<{
          name: string;
          details?: { parameter_size?: string; family?: string };
        }>;
      };

      // Query each model's actual capabilities via /api/show
      const models: ModelInfo[] = [];
      for (const m of data.models ?? []) {
        const nameLower = m.name.toLowerCase();
        const isEmbedding =
          nameLower.includes("embed") ||
          nameLower.includes("nomic") ||
          nameLower.includes("bert");

        // Check capabilities from /api/show (fast local call)
        let supportsTools = false;
        let contextLength = 0;
        try {
          const showResp = await fetch(`${this.#baseUrl}/api/show`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: m.name }),
          });
          if (showResp.ok) {
            const showData = (await showResp.json()) as {
              capabilities?: string[];
              model_info?: Record<string, unknown>;
            };
            supportsTools = showData.capabilities?.includes("tools") ?? false;
            // Extract context_length from model_info if available
            const infoKeys = Object.keys(showData.model_info ?? {});
            const ctxKey = infoKeys.find((k) => k.endsWith(".context_length"));
            if (ctxKey && showData.model_info) {
              contextLength = (showData.model_info[ctxKey] as number) ?? 0;
            }
          }
        } catch {
          // /api/show failed — leave defaults
        }

        models.push({
          id: m.name,
          name: m.name,
          provider: "ollama" as const,
          context_length: contextLength,
          description: m.details?.parameter_size
            ? `${m.details.family ?? ""} ${m.details.parameter_size}`.trim()
            : undefined,
          type: isEmbedding ? ("embedding" as const) : ("chat" as const),
          supports_tools: supportsTools,
        });
      }

      return models;
    } catch (error) {
      console.error("[LLM] Failed to list Ollama models:", error);
      return [];
    }
  }

  /** Get embeddings via Ollama /api/embeddings endpoint. */
  async getEmbedding(
    text: string,
    model?: string,
    signal?: AbortSignal,
  ): Promise<number[]> {
    let embModel =
      model ?? settings.all.OLLAMA_EMBEDDING_MODEL ?? "nomic-embed-text:latest";
    if (embModel.startsWith("ollama:")) embModel = embModel.substring(7);
    try {
      const response = await fetch(`${this.#baseUrl}/api/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: embModel, prompt: text }),
        signal,
      });
      if (!response.ok) {
        console.error(`[LLM] Ollama embedding failed: ${response.status}`);
        return [];
      }
      const data = (await response.json()) as { embedding?: number[] };
      return data.embedding ?? [];
    } catch (error) {
      console.error("[LLM] Ollama embedding error:", error);
      return [];
    }
  }
}

/* ─── OpenRouter Provider ─── */

class OpenRouterProvider implements LLMProvider {
  readonly type: LLMProviderType = "openrouter";
  #baseUrl: string;

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl.replace(/\/$/, "");
  }

  /** Get the API key, preferring runtime header over provider-specific config. */
  #getApiKey(headerKey?: string): string {
    return headerKey ?? settings.all.OPENROUTER_API_KEY;
  }

  async chat(
    options: ChatCompletionOptions & { apiKey?: string },
  ): Promise<ChatCompletionResult> {
    let model = options.model ?? settings.all.OPENROUTER_MODEL;
    if (model.startsWith("openrouter:")) model = model.substring(11);
    const apiKey = this.#getApiKey(options.apiKey);

    const bodyObj: any = {
      model,
      messages: options.messages,
      stream: true,
      max_tokens: options.maxTokens ?? settings.all.OPENROUTER_MAX_TOKENS,
    };
    if (options.reasoning) bodyObj.reasoning = options.reasoning;
    if (options.responseFormat) bodyObj.response_format = options.responseFormat;
    if (options.temperature !== undefined) {
      bodyObj.temperature = options.temperature;
    }
    if (options.tools && options.tools.length > 0) {
      bodyObj.tools = options.tools;
    }

    const response = await fetch(`${this.#baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        "HTTP-Referer": "https://agem.local",
        "X-Title": "AGEM Molecular Agent System",
      },
      body: JSON.stringify(bodyObj),
      signal: options.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "Unknown error");
      throw new Error(
        `OpenRouter chat failed: ${response.status} — ${errorText}`,
      );
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("OpenRouter: No response body reader available");
    }

    const decoder = new TextDecoder();
    let fullContent = "";
    let thinking = "";
    let finishReason: string | undefined;
    let toolCallsMap: Record<number, any> = {};
    let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

    // Read timeout: if no data arrives for 90s, abort the stream
    const READ_TIMEOUT_MS = 90_000;
    let lastDataTime = Date.now();

    let buffer = "";
    while (true) {
      let timeoutId: ReturnType<typeof setTimeout> | null = null;

      const readPromise = reader.read();
      const timeoutPromise = new Promise<never>(
        (_resolve, reject) => {
          timeoutId = setTimeout(() => {
            const silenceMs = Date.now() - lastDataTime;
            console.warn(
              `[LLM] OpenRouter read timeout after ${Math.round(silenceMs / 1000)}s silence — aborting stream`,
            );
            reader.cancel().catch(() => {});
            reject(new ProviderReadTimeoutError(silenceMs));
          }, READ_TIMEOUT_MS);
        },
      );

      let readResult: Awaited<ReturnType<typeof reader.read>>;
      try {
        readResult = await Promise.race([readPromise, timeoutPromise]);
      } finally {
        // Never let an old liveness timer fire during a later stream read.
        if (timeoutId !== null) clearTimeout(timeoutId);
      }

      const { value, done } = readResult;

      if (done) break;
      lastDataTime = Date.now();

      const chunk = decoder.decode(value, { stream: true });
      buffer += chunk;
      const rawLines = buffer.split("\n");
      buffer = rawLines.pop() || ""; // Save partial line for next chunk

      for (const line of rawLines) {
        if (!line.startsWith("data: ")) continue;
        const dataStr = line.slice(6).trim();
        if (dataStr === "[DONE]") continue;

        let parsed: {
            choices?: Array<{
              delta?: {
                content?: string;
                reasoning?: string;
                tool_calls?: any[];
              };
              finish_reason?: string;
            }>;
            usage?: any;
            error?: { message?: string; code?: number; type?: string };
          };
        try {
          parsed = JSON.parse(dataStr) as typeof parsed;
        } catch {
          // Invalid framing is ignorable; a parsed provider error is not.
          continue;
        }

        // Mid-stream OpenRouter errors are terminal SSE events. Never return
        // the preceding partial content as a successful completion.
        if (parsed.error) {
          const errMsg = parsed.error.message ?? "Unknown stream error";
          console.error(
            `[LLM] OpenRouter stream error: ${errMsg} (code: ${parsed.error.code})`,
          );
          if (errMsg.includes("rate limit") || parsed.error.code === 429) {
            throw new Error(`OpenRouter rate limited: ${errMsg}`);
          }
          throw new Error(`OpenRouter stream error: ${errMsg}`);
        }

        const delta = parsed.choices?.[0]?.delta;
        if (delta?.content) {
          fullContent += delta.content;
          options.onToken?.(delta.content);
        }
        if (delta?.reasoning) {
          thinking += delta.reasoning;
          options.onThinking?.(delta.reasoning);
        }
        if (delta?.tool_calls) {
          for (const call of delta.tool_calls) {
            const idx = call.index ?? 0;
            if (!toolCallsMap[idx])
              toolCallsMap[idx] = {
                id: call.id,
                type: call.type,
                function: { name: "", arguments: "" },
              };
            if (call.id) toolCallsMap[idx].id = call.id;
            if (call.function?.name)
              toolCallsMap[idx].function.name += call.function.name;
            if (call.function?.arguments)
              toolCallsMap[idx].function.arguments += call.function.arguments;
          }
        }
        if (parsed.usage) {
          usage = {
            prompt_tokens: parsed.usage.prompt_tokens ?? 0,
            completion_tokens: parsed.usage.completion_tokens ?? 0,
            total_tokens: parsed.usage.total_tokens ?? 0,
          };
          options.onUsage?.(usage);
        }

        // Detect truncation or completion
        const parsedFinishReason = parsed.choices?.[0]?.finish_reason;
        if (parsedFinishReason) finishReason = parsedFinishReason;
        if (parsedFinishReason === "length") {
          console.warn(
            `[LLM] OpenRouter response truncated (finish_reason=length). Caller must retry with a smaller task or a larger output budget.`,
          );
        }
      }
    }

    let finalToolCalls = Object.values(toolCallsMap);
    if (finalToolCalls.length === 0) finalToolCalls = undefined as any;

    return {
      content: fullContent,
      thinking: thinking || undefined,
      tool_calls: finalToolCalls,
      finishReason,
      usage,
    };
  }

  async listModels(apiKey?: string): Promise<ModelInfo[]> {
    const key = this.#getApiKey(apiKey);
    const authHeaders = {
      Authorization: `Bearer ${key}`,
      "HTTP-Referer": "https://agem.local",
    };

    try {
      const response = await fetch(`${this.#baseUrl}/models`, {
        headers: authHeaders,
      });
      if (!response.ok) return [];

      const data = (await response.json()) as {
        data?: Array<{
          id: string;
          name: string;
          context_length?: number;
          description?: string;
          pricing?: {
            prompt: string;
            completion: string;
          };
          supported_parameters?: string[];
          top_provider?: { context_length?: number };
        }>;
      };

      const models: ModelInfo[] = (data.data ?? []).map((m) => ({
        id: m.id,
        name: m.name ?? m.id,
        provider: "openrouter" as const,
        context_length: m.context_length ?? m.top_provider?.context_length ?? 0,
        description: m.description,
        type: m.id.toLowerCase().includes("embed")
          ? ("embedding" as const)
          : ("chat" as const),
        pricing: m.pricing,
        supports_tools: m.supported_parameters?.includes("tools") ?? false,
      }));

      // Fetch embedding models from separate endpoint (per graph-rlm pattern)
      try {
        const embResponse = await fetch(`${this.#baseUrl}/embeddings/models`, {
          headers: authHeaders,
        });
        if (embResponse.ok) {
          const embData = (await embResponse.json()) as {
            data?: Array<{
              id: string;
              name?: string;
              context_length?: number;
              pricing?: any;
            }>;
          };
          for (const em of embData.data ?? []) {
            // Skip if already in chat models list
            if (!models.some((m) => m.id === em.id)) {
              models.push({
                id: em.id,
                name: em.name ?? em.id,
                provider: "openrouter" as const,
                context_length: em.context_length ?? 0,
                type: "embedding" as const,
                pricing: em.pricing,
                supports_tools: false,
              });
            }
          }
        }
      } catch {
        // Embedding models endpoint may not be available
      }

      return models;
    } catch (error) {
      console.error("[LLM] Failed to list OpenRouter models:", error);
      return [];
    }
  }

  /** Get embeddings via OpenRouter /embeddings endpoint (OpenAI format). */
  async getEmbedding(
    text: string,
    model?: string,
    signal?: AbortSignal,
  ): Promise<number[]> {
    let embModel =
      model ??
      settings.all.OPENROUTER_EMBEDDING_MODEL ??
      "google/gemini-embedding-001";
    if (embModel.startsWith("openrouter:")) embModel = embModel.substring(11);
    const key = this.#getApiKey();
    try {
      const response = await fetch(`${this.#baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
          "HTTP-Referer": "https://agem.local",
        },
        body: JSON.stringify({ model: embModel, input: text }),
        signal,
      });
      if (!response.ok) {
        console.error(`[LLM] OpenRouter embedding failed: ${response.status}`);
        return [];
      }
      const data = (await response.json()) as {
        data?: Array<{ embedding?: number[] }>;
      };
      return data.data?.[0]?.embedding ?? [];
    } catch (error) {
      console.error("[LLM] OpenRouter embedding error:", error);
      return [];
    }
  }

  /**
   * Embed many texts in ONE request.
   *
   * The /embeddings endpoint takes an array for `input` and returns one vector
   * per element, so N texts cost one round-trip instead of N. That matters
   * because a graph cycle embeds every store entry: with a local model the
   * per-call overhead was ~0.02s and a sequential loop was tolerable, but a
   * remote provider costs ~0.34s per call and the same loop turned a 3-minute
   * cycle into the dominant cost of a run.
   *
   * Order is not guaranteed by the API, so results are placed by their `index`
   * rather than by arrival. A short vector array is padded with empties so the
   * caller's positional contract always holds.
   */
  async getEmbeddings(
    texts: string[],
    model?: string,
    signal?: AbortSignal,
  ): Promise<number[][]> {
    if (texts.length === 0) return [];
    let embModel =
      model ??
      settings.all.OPENROUTER_EMBEDDING_MODEL ??
      "nvidia/nemotron-3-embed-1b:free";
    if (embModel.startsWith("openrouter:")) embModel = embModel.substring(11);
    const key = this.#getApiKey();
    try {
      const response = await fetch(`${this.#baseUrl}/embeddings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${key}`,
          "HTTP-Referer": "https://agem.local",
        },
        body: JSON.stringify({ model: embModel, input: texts }),
        signal,
      });
      if (!response.ok) {
        console.error(
          `[LLM] OpenRouter batch embedding failed: ${response.status}`,
        );
        return [];
      }
      const data = (await response.json()) as {
        data?: Array<{ embedding?: number[]; index?: number }>;
      };
      const out: number[][] = new Array(texts.length).fill(null).map(() => []);
      (data.data ?? []).forEach((item, position) => {
        const at = typeof item.index === "number" ? item.index : position;
        if (at >= 0 && at < out.length) out[at] = item.embedding ?? [];
      });
      return out;
    } catch (error) {
      console.error("[LLM] OpenRouter batch embedding error:", error);
      return [];
    }
  }
}

/* ─── Anthropic Provider ─── */

class AnthropicProvider implements LLMProvider {
  readonly type: LLMProviderType = "anthropic";
  #baseUrl: string;

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl.replace(/\/$/, "");
  }

  /** Get the API key, preferring runtime header over provider-specific config. */
  #getApiKey(headerKey?: string): string {
    return headerKey ?? settings.all.ANTHROPIC_API_KEY;
  }

  /** Convert common ChatCompletionOptions to Anthropic's payload format. */
  static toAnthropicPayload(options: ChatCompletionOptions, model: string) {
    // Filter out system messages
    const systemMessages = options.messages.filter((m) => m.role === "system");
    const otherMessages = options.messages.filter((m) => m.role !== "system");

    // Convert system messages to content blocks (to support caching)
    const system =
      systemMessages.length > 0
        ? systemMessages
            .map((m) => {
              if (typeof m.content === "string") {
                const block: any = { type: "text", text: m.content };
                if (m.cache_control) block.cache_control = m.cache_control;
                return block;
              }
              return m.content;
            })
            .flat()
        : undefined;

    // Convert tools
    const tools = options.tools?.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }));

    // Convert other messages
    const messages: any[] = [];
    let pendingToolResults: any[] = [];

    for (const m of otherMessages) {
      const isTool = m.role === "tool" || !!m.tool_call_id;

      if (isTool) {
        if (!m.tool_call_id) {
          console.warn(
            `[LLM] Skipping tool result for role 'tool' with missing tool_call_id (Name: ${m.name || "unknown"}, Content: ${typeof m.content === "string" ? m.content.slice(0, 50) : "[object]"}) in Anthropic payload`,
          );
          continue;
        }
        pendingToolResults.push({
          type: "tool_result",
          tool_use_id: m.tool_call_id,
          content: m.content,
        });
        continue;
      }

      // If we have tool results pending and move to a non-tool message, flush them
      if (pendingToolResults.length > 0) {
        messages.push({
          role: "user",
          content: pendingToolResults,
        });
        pendingToolResults = [];
      }

      if (m.role === "assistant") {
        const content: any[] = [];
        if (m.content) {
          content.push({ type: "text", text: m.content });
        }
        if (m.tool_calls) {
          for (const tc of m.tool_calls) {
            let input = {};
            if (typeof tc.function.arguments === "string") {
              try {
                input = JSON.parse(tc.function.arguments || "{}");
              } catch (e) {
                console.warn(
                  `[LLM] Failed to parse tool arguments in history for ${tc.function.name}, attempting repair...`,
                );
                // Attempt simple repair: find last closing brace
                const raw = tc.function.arguments || "{}";
                const lastBrace = raw.lastIndexOf("}");
                if (lastBrace > 0) {
                  try {
                    input = JSON.parse(raw.substring(0, lastBrace + 1));
                  } catch {
                    input = {};
                  }
                } else {
                  input = {};
                }
              }
            } else {
              input = tc.function.arguments || {};
            }

            content.push({
              type: "tool_use",
              id: tc.id,
              name: tc.function.name,
              input,
            });
          }
        }
        messages.push({ role: "assistant", content });
      } else {
        // User message
        let content = m.content;
        if (typeof content === "string" && m.cache_control) {
          content = [
            { type: "text", text: content, cache_control: m.cache_control },
          ];
        }
        messages.push({
          role: m.role === "system" ? "user" : m.role,
          content,
        });
      }
    }

    // Flush any remaining tool results
    if (pendingToolResults.length > 0) {
      messages.push({
        role: "user",
        content: pendingToolResults,
      });
    }

    return {
      model,
      messages,
      system,
      tools: tools && tools.length > 0 ? tools : undefined,
      max_tokens: options.maxTokens ?? settings.all.ANTHROPIC_MAX_TOKENS,
      stream: true,
    };
  }

  async chat(
    options: ChatCompletionOptions & { apiKey?: string },
  ): Promise<ChatCompletionResult> {
    const config = settings.getLLMConfig();
    let model = options.model ?? config.model;
    if (model.startsWith("anthropic:")) model = model.substring(10);
    const apiKey = this.#getApiKey(options.apiKey);

    const bodyObj = AnthropicProvider.toAnthropicPayload(options, model);
    const url = this.#baseUrl.endsWith("/v1")
      ? `${this.#baseUrl}/messages`
      : `${this.#baseUrl}/v1/messages`;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(bodyObj),
      signal: options.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "Unknown error");
      throw new Error(
        `Anthropic chat failed: ${response.status} — ${errorText}`,
      );
    }

    return AnthropicProvider.handleAnthropicStream(response, options);
  }

  /** Static helper to handle Anthropic's SSE stream format. */
  static async handleAnthropicStream(
    response: Response,
    options: ChatCompletionOptions,
  ): Promise<ChatCompletionResult> {
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Anthropic: No response body reader available");
    }

    const decoder = new TextDecoder();
    let fullContent = "";
    let toolCalls: any[] = [];
    let usage = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };

    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      const chunk = decoder.decode(value, { stream: true });
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() || ""; // Save partial line for next chunk

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data: ")) continue;
        const dataStr = line.slice(6).trim();
        if (dataStr === "[DONE]") continue;

        try {
          const evt = JSON.parse(dataStr);
          if (evt.type === "message_start") {
            usage.prompt_tokens = evt.message.usage.input_tokens;
            usage.cache_creation_input_tokens =
              evt.message.usage.cache_creation_input_tokens || 0;
            usage.cache_read_input_tokens =
              evt.message.usage.cache_read_input_tokens || 0;
          } else if (
            evt.type === "content_block_delta" &&
            evt.delta.type === "text_delta"
          ) {
            fullContent += evt.delta.text;
            options.onToken?.(evt.delta.text);
          } else if (
            evt.type === "content_block_start" &&
            evt.content_block.type === "tool_use"
          ) {
            // Robust ID capture: check content_block.id, then top-level id, then fallback
            const toolId =
              evt.content_block.id ||
              evt.id ||
              `call_${Math.random().toString(36).substring(2, 11)}`;
            console.log(
              `[LLM] Anthropic/MiniMax tool_use start: idx=${evt.index}, id=${toolId}, name=${evt.content_block.name}`,
            );

            toolCalls[evt.index] = {
              id: toolId,
              type: "function",
              function: {
                name: evt.content_block.name,
                arguments: "",
              },
            };
          } else if (
            evt.type === "content_block_delta" &&
            evt.delta.type === "input_json_delta"
          ) {
            // Guard against malformed deltas. MiniMax's "Anthropic-compatible"
            // stream is not faithful: it can emit input_json_delta events with a
            // missing/undefined partial_json. The naive `+= partial_json` then
            // appends the literal "undefined" into the arguments string, which
            // parses on the live call but fails JSON.parse forever after when the
            // tool_call is replayed from history (seen as repeated
            // "Failed to parse tool arguments in history for run_agem_cycle").
            // Only append real string fragments; ignore undefined/null.
            const fragment = evt.delta.partial_json;
            if (toolCalls[evt.index] && typeof fragment === "string") {
              toolCalls[evt.index].function.arguments += fragment;
            }
          } else if (evt.type === "message_delta") {
            usage.completion_tokens = evt.usage.output_tokens;
          }
        } catch (err) {
          console.error(`[LLM] Failed to parse Anthropic stream chunk: ${err}`);
        }
      }
    }

    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    let finalToolCalls = toolCalls.filter(Boolean);

    // Normalize argument strings: an empty or whitespace-only accumulation means
    // the model sent a tool_use block with no usable input_json_delta (common
    // with MiniMax). Store "{}" so JSON.parse succeeds on both the live call and
    // every later history replay, instead of "" → "Unexpected end of JSON input".
    for (const tc of finalToolCalls) {
      if (tc?.function && !tc.function.arguments.trim()) {
        tc.function.arguments = "{}";
      }
    }

    if (finalToolCalls.length === 0 && fullContent.trim()) {
      // Fallback for models that output XML/JSON in text delta (like MiniMax M2.5)
      const extracted = OllamaProvider.extractToolCallsFromContent(fullContent);
      if (extracted) {
        console.log(
          `[LLM] Extracted ${extracted.length} tool call(s) from Anthropic text stream for model '${options.model}'`,
        );
        finalToolCalls = extracted;
        fullContent = ""; // Clear narration if it was purely a tool call wrapper
      }
    }

    if (finalToolCalls.length === 0) finalToolCalls = undefined as any;

    return {
      content: fullContent,
      tool_calls: finalToolCalls,
      usage,
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    return [
      {
        id: "claude-3-5-sonnet-20241022",
        name: "Claude 3.5 Sonnet",
        provider: "anthropic",
        context_length: 200000,
        type: "chat",
      },
      {
        id: "claude-3-5-haiku-20241022",
        name: "Claude 3.5 Haiku",
        provider: "anthropic",
        context_length: 200000,
        type: "chat",
      },
    ];
  }

  async getEmbedding(
    _text: string,
    _model?: string,
    _signal?: AbortSignal,
  ): Promise<number[]> {
    console.warn("[LLM] Anthropic does not provide an embedding API.");
    return [];
  }
}

/* ─── MiniMax Provider ─── */

class MinimaxProvider implements LLMProvider {
  readonly type: LLMProviderType = "minimax";
  #baseUrl: string;

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl.replace(/\/$/, "");
  }

  /** Get the API key, preferring runtime header over provider-specific config. */
  #getApiKey(headerKey?: string): string {
    return headerKey ?? settings.all.MINIMAX_API_KEY;
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    const apiKey = this.#getApiKey(options.apiKey);
    let model = options.model ?? settings.all.MINIMAX_MODEL;
    if (model.startsWith("minimax:")) model = model.substring(8);

    // If using Anthropic-compatible endpoint
    if (this.#baseUrl.includes("anthropic")) {
      const bodyObj = AnthropicProvider.toAnthropicPayload(options, model);
      const url = this.#baseUrl.endsWith("/v1")
        ? `${this.#baseUrl}/messages`
        : `${this.#baseUrl}/v1/messages`;

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(bodyObj),
        signal: options.signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "Unknown error");
        throw new Error(
          `MiniMax (Anthropic) chat failed: ${response.status} — ${errorText}`,
        );
      }

      return AnthropicProvider.handleAnthropicStream(response, options);
    }

    // Default OpenAI-compatible endpoint
    const bodyObj: any = {
      model,
      messages: options.messages,
      stream: true,
    };
    if (options.tools && options.tools.length > 0) {
      bodyObj.tools = options.tools;
    }

    const groupId = settings.all.MINIMAX_GROUP_ID;
    const url = groupId
      ? `${this.#baseUrl}/chat/completions?GroupId=${groupId}`
      : `${this.#baseUrl}/chat/completions`;

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(bodyObj),
      signal: options.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "Unknown error");
      throw new Error(`MiniMax chat failed: ${response.status} — ${errorText}`);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("MiniMax: No response body reader available");
    }

    const decoder = new TextDecoder();
    let fullContent = "";
    let toolCallsMap: Record<number, any> = {};
    let usage = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };

    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      const chunk = decoder.decode(value, { stream: true });
      buffer += chunk;
      const rawLines = buffer.split("\n");
      buffer = rawLines.pop() || ""; // Save partial line for next chunk

      for (const line of rawLines) {
        if (!line.startsWith("data: ")) continue;
        const dataStr = line.slice(6).trim();
        if (dataStr === "[DONE]") continue;

        try {
          const parsed = JSON.parse(dataStr) as {
            choices?: Array<{
              delta?: {
                content?: string;
                tool_calls?: any[];
              };
            }>;
            usage?: any;
          };

          const delta = parsed.choices?.[0]?.delta;
          if (delta?.content) {
            fullContent += delta.content;
            options.onToken?.(delta.content);
          }
          if (delta?.tool_calls) {
            for (const call of delta.tool_calls) {
              const idx = call.index ?? 0;
              if (!toolCallsMap[idx])
                toolCallsMap[idx] = {
                  id: call.id || `call_${Date.now()}_${idx}`,
                  type: call.type ?? "function",
                  function: { name: "", arguments: "" },
                };
              if (call.id) toolCallsMap[idx].id = call.id;
              if (call.function?.name)
                toolCallsMap[idx].function.name += call.function.name;
              if (call.function?.arguments)
                toolCallsMap[idx].function.arguments += call.function.arguments;
            }
          }
          if (parsed.usage) {
            usage.prompt_tokens = parsed.usage.prompt_tokens ?? 0;
            usage.completion_tokens = parsed.usage.completion_tokens ?? 0;
            usage.total_tokens = parsed.usage.total_tokens ?? 0;
            if (parsed.usage.prompt_tokens_details?.cached_tokens) {
              usage.cache_read_input_tokens =
                parsed.usage.prompt_tokens_details.cached_tokens;
            }
          }
        } catch {
          // Skip malformed data
        }
      }
    }

    let finalToolCalls = Object.values(toolCallsMap);
    if (finalToolCalls.length === 0) finalToolCalls = undefined as any;

    return {
      content: fullContent,
      tool_calls: finalToolCalls,
      usage,
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    const apiKey = this.#getApiKey();
    try {
      // 1. Try Anthropic-compatible models list if base URL suggests it
      if (this.#baseUrl.includes("anthropic")) {
        const response = await fetch(`${this.#baseUrl}/v1/models`, {
          headers: { "x-api-key": apiKey },
        });
        if (response.ok) {
          const data = (await response.json()) as any;
          if (data.data && Array.isArray(data.data)) {
            return data.data.map((m: any) => ({
              id: m.id,
              name: m.display_name ?? m.id,
              provider: "minimax",
              context_length: m.context_window ?? 128000,
              type: m.type === "model" ? "chat" : m.type,
              supports_tools: true,
            }));
          }
        }
      }

      // 2. Fallback to standard V1 models list
      const isAnthropic = this.#baseUrl.includes("anthropic");
      const url = isAnthropic
        ? "https://api.minimax.io/v1/models"
        : `${this.#baseUrl}/models`;

      const response = await fetch(url, {
        headers: isAnthropic
          ? { "x-api-key": apiKey }
          : { Authorization: `Bearer ${apiKey}` },
      });

      if (response.ok) {
        const data = (await response.json()) as any;
        if (data.data && Array.isArray(data.data)) {
          return data.data.map((m: any) => ({
            id: m.id,
            name: m.id,
            provider: "minimax",
            context_length: 128000, // Default for MiniMax 6.x/M2.x
            type: m.id.includes("embo") ? "embedding" : "chat",
            supports_tools: !m.id.includes("embo"),
          }));
        }
      }
    } catch (error) {
      console.warn("[LLM] MiniMax listModels failed:", error);
    }

    // 3. Last resort: Hardcoded fallback (updated)
    return [
      {
        id: "MiniMax-M2.7",
        name: "MiniMax-M2.7 (Current)",
        provider: "minimax",
        context_length: 128000,
        type: "chat",
        supports_tools: true,
      },
      {
        id: "abab6.5s-chat",
        name: "MiniMax abab6.5s",
        provider: "minimax",
        context_length: 128000,
        type: "chat",
        supports_tools: true,
      },
      {
        id: "embo-01",
        name: "MiniMax embo-01 (Embedding)",
        provider: "minimax",
        context_length: 4096,
        type: "embedding",
      },
    ];
  }

  async getEmbedding(
    text: string,
    model?: string,
    signal?: AbortSignal,
  ): Promise<number[]> {
    const apiKey = this.#getApiKey();
    let embModel = model ?? settings.all.MINIMAX_EMBEDDING_MODEL ?? "embo-01";
    if (embModel.startsWith("minimax:")) embModel = embModel.substring(8);

    try {
      const groupId = settings.all.MINIMAX_GROUP_ID;
      const url = groupId
        ? `${this.#baseUrl}/embeddings?GroupId=${groupId}`
        : `${this.#baseUrl}/embeddings`;

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: embModel,
          texts: [text],
          type: "db",
        }),
        signal,
      });
      if (!response.ok) {
        console.error(`[LLM] MiniMax embedding failed: ${response.status}`);
        return [];
      }
      const data = (await response.json()) as any;
      if (data.data?.[0]?.embedding) return data.data[0].embedding;
      if (data.vectors?.[0]) return data.vectors[0];
      return [];
    } catch (error) {
      console.error("[LLM] MiniMax embedding error:", error);
      return [];
    }
  }
}

/* ─── SubQ Provider ─── */

/** Reasoning efforts SubQ's Chat Completions `reasoning_effort` accepts. */
const SUBQ_REASONING_EFFORTS = new Set(["low", "medium", "high"]);

/**
 * SubQ Savant via the official OpenAI SDK (Chat Completions, streamed).
 *
 * SubQ is OpenAI-compatible at https://api.subq.ai/v1. It has no embeddings
 * endpoint, so keep EMBEDDING_PROVIDER on another provider when using it.
 */
class SubQProvider implements LLMProvider {
  readonly type: LLMProviderType = "subq";
  #baseUrl: string;

  constructor(baseUrl: string) {
    this.#baseUrl = baseUrl.replace(/\/$/, "");
  }

  /** Build an SDK client, preferring a runtime key over the configured one. */
  #client(headerKey?: string): OpenAI {
    return new OpenAI({
      apiKey: headerKey ?? settings.all.SUBQ_API_KEY,
      baseURL: this.#baseUrl,
      maxRetries: 2,
    });
  }

  async chat(options: ChatCompletionOptions): Promise<ChatCompletionResult> {
    let model = options.model ?? settings.all.SUBQ_MODEL;
    if (model.startsWith("subq:")) model = model.substring(5);

    const body: Record<string, unknown> = {
      model,
      messages: options.messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: options.maxTokens ?? settings.all.SUBQ_MAX_TOKENS,
    };
    const effort = options.reasoning?.effort;
    if (effort && SUBQ_REASONING_EFFORTS.has(effort)) {
      body.reasoning_effort = effort;
    }
    if (options.responseFormat) body.response_format = options.responseFormat;
    if (options.temperature !== undefined) body.temperature = options.temperature;
    if (options.tools && options.tools.length > 0) body.tools = options.tools;

    // Liveness: abort if the stream goes silent, like the OpenRouter path.
    const READ_TIMEOUT_MS = 90_000;
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onOuterAbort, { once: true });
    let lastDataTime = Date.now();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, READ_TIMEOUT_MS);
    };

    let fullContent = "";
    let thinking = "";
    let finishReason: string | undefined;
    const toolCallsMap: Record<number, any> = {};
    let usage: ChatCompletionResult["usage"] = {
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    };

    try {
      armTimer();
      const stream = (await this.#client(options.apiKey).chat.completions.create(
        body as any,
        { signal: controller.signal },
      )) as unknown as AsyncIterable<any>;

      for await (const chunk of stream) {
        lastDataTime = Date.now();
        armTimer();
        const choice = chunk.choices?.[0];
        const delta = choice?.delta ?? {};
        if (delta.content) {
          fullContent += delta.content;
          options.onToken?.(delta.content);
        }
        const reasoning: string | undefined =
          delta.reasoning ?? delta.reasoning_content;
        if (reasoning) {
          thinking += reasoning;
          options.onThinking?.(reasoning);
        }
        for (const call of delta.tool_calls ?? []) {
          const idx = call.index ?? 0;
          toolCallsMap[idx] ??= {
            id: call.id,
            type: call.type ?? "function",
            function: { name: "", arguments: "" },
          };
          if (call.id) toolCallsMap[idx].id = call.id;
          if (call.function?.name) toolCallsMap[idx].function.name += call.function.name;
          if (call.function?.arguments) {
            toolCallsMap[idx].function.arguments += call.function.arguments;
          }
        }
        if (chunk.usage) {
          usage = {
            prompt_tokens: chunk.usage.prompt_tokens ?? 0,
            completion_tokens: chunk.usage.completion_tokens ?? 0,
            total_tokens: chunk.usage.total_tokens ?? 0,
          };
          options.onUsage?.(usage);
        }
        if (choice?.finish_reason) {
          finishReason = choice.finish_reason;
          if (finishReason === "length") {
            console.warn(
              `[LLM] SubQ response truncated (finish_reason=length). Caller must retry with a smaller task or a larger output budget.`,
            );
          }
        }
      }
    } catch (error) {
      if (timedOut) throw new ProviderReadTimeoutError(Date.now() - lastDataTime);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`SubQ chat failed: ${message}`);
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onOuterAbort);
    }

    const toolCalls = Object.values(toolCallsMap);
    return {
      content: fullContent,
      thinking: thinking || undefined,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
      finishReason,
      usage,
    };
  }

  async listModels(apiKey?: string): Promise<ModelInfo[]> {
    try {
      const page = await this.#client(apiKey).models.list();
      // Snap models answer the Decisions API, not Chat Completions.
      return page.data.filter((m) => m.id.includes("savant")).map((m) => ({
        id: m.id,
        name: m.id,
        provider: "subq" as const,
        context_length: 4_000_000,
        type: "chat" as const,
        supports_tools: true,
      }));
    } catch (error) {
      console.error("[LLM] Failed to list SubQ models:", error);
      const fallback = settings.all.SUBQ_MODEL;
      return [
        {
          id: fallback,
          name: fallback,
          provider: "subq",
          context_length: 4_000_000,
          type: "chat",
          supports_tools: true,
        },
      ];
    }
  }

  /** SubQ has no embeddings endpoint; callers treat [] as "unavailable". */
  async getEmbedding(): Promise<number[]> {
    console.error(
      "[LLM] SubQ has no embeddings endpoint. Set EMBEDDING_PROVIDER to another provider.",
    );
    return [];
  }
}

/* ─── Factory ─── */

/** Create the appropriate LLM provider based on configuration. */
export function createProvider(type?: LLMProviderType): LLMProvider {
  const providerType = type ?? settings.getLLMConfig().provider;
  const allConfig = settings.all;

  // Use provider-specific config, not just the active provider's config
  switch (providerType) {
    case "ollama":
      return new OllamaProvider(
        allConfig.OLLAMA_BASE_URL || "http://localhost:11434",
      );
    case "openrouter":
      return new OpenRouterProvider(
        allConfig.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
      );
    case "anthropic":
      return new AnthropicProvider(
        allConfig.ANTHROPIC_BASE_URL || "https://api.anthropic.com/v1",
      );
    case "minimax":
      return new MinimaxProvider(
        allConfig.MINIMAX_BASE_URL || "https://api.minimax.chat/v1",
      );
    case "subq":
      return new SubQProvider(allConfig.SUBQ_BASE_URL || "https://api.subq.ai/v1");
    default:
      throw new Error(`Unknown LLM provider: ${providerType}`);
  }
}

export function getActiveProvider(): LLMProvider {
  return createProvider();
}

export type { LLMProvider };
