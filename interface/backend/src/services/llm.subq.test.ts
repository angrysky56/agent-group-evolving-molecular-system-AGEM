import { afterEach, describe, expect, it, vi } from "vitest";
import { createProvider } from "./llm.js";

/** Build a streamed Chat Completions response from SSE data objects. */
function sseResponse(events: unknown[]): Response {
  const text =
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") +
    "data: [DONE]\n\n";
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("SubQ provider (OpenAI SDK)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams content, reasoning, tool calls and usage from Chat Completions", async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      sseResponse([
        { choices: [{ index: 0, delta: { reasoning: "think " } }] },
        { choices: [{ index: 0, delta: { content: "Hel" } }] },
        { choices: [{ index: 0, delta: { content: "lo" } }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, finish_reason: "tool_calls" },
          ],
        },
        { choices: [], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    const tokens: string[] = [];
    const provider = createProvider("subq");

    const result = await provider.chat({
      messages: [{ role: "user", content: "hi" }],
      model: "subq:subq-savant-latest",
      reasoning: { effort: "high" },
      apiKey: "test-key",
      onToken: (t) => tokens.push(t),
    });

    expect(provider.type).toBe("subq");
    expect(result.content).toBe("Hello");
    expect(tokens).toEqual(["Hel", "lo"]);
    expect(result.thinking).toBe("think ");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } },
    ]);
    expect(result.usage.total_tokens).toBe(12);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/chat\/completions$/);
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("subq-savant-latest");
    expect(body.stream).toBe(true);
    expect(body.reasoning_effort).toBe("high");
    expect(typeof body.max_tokens).toBe("number");
  });

  it("drops reasoning efforts SubQ does not accept", async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      sseResponse([{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]),
    );
    vi.stubGlobal("fetch", fetchMock);

    await createProvider("subq").chat({
      messages: [{ role: "user", content: "hi" }],
      reasoning: { effort: "max" },
      apiKey: "test-key",
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("reports an HTTP error instead of returning empty content", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { message: "bad key" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    await expect(
      createProvider("subq").chat({
        messages: [{ role: "user", content: "hi" }],
        apiKey: "wrong",
      }),
    ).rejects.toThrow("SubQ chat failed");
  });

  it("returns no embedding because SubQ has no embeddings endpoint", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await createProvider("subq").getEmbedding("text")).toEqual([]);
  });
});
