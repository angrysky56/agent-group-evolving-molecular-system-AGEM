import { afterAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agem-sessions-"));
const base = join(root, "kb");
vi.doMock("../config.js", () => ({
  settings: { all: { KNOWLEDGE_BASE_PATH: base } },
}));
const { sessionStore } = await import("./session-store.js");
const { knowledgeBase } = await import("./knowledge-base.js");

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("file-backed stores stay inside their directory", () => {
  it("rejects session ids that are paths", () => {
    const victim = join(root, "victim.json");
    writeFileSync(victim, JSON.stringify({ id: "x", messages: [] }));
    expect(sessionStore.get("../../victim")).toBeNull();
    expect(sessionStore.delete("../../victim")).toBe(false);
    expect(existsSync(victim)).toBe(true);
  });

  it("does not mistake a sibling directory for the knowledge base", () => {
    mkdirSync(`${base}-old`);
    writeFileSync(join(`${base}-old`, "secret.md"), "secret");
    expect(knowledgeBase.read("../kb-old/secret.md")).toBeNull();
    expect(knowledgeBase.write("../kb-old/new.md", "x")).toBe(false);
    expect(knowledgeBase.write("reports/ok.md", "fine")).toBe(true);
    expect(knowledgeBase.read("reports/ok.md")).toBe("fine");
  });

  it("auto-creates a session under the given id and leaves no orphan", () => {
    sessionStore.addMessage("cli-123", {
      id: "m",
      role: "user",
      content: "hello",
      timestamp: 0,
    });
    expect(readdirSync(join(base, "sessions"))).toEqual(["cli-123.json"]);
    expect(sessionStore.get("cli-123")?.messages).toHaveLength(1);
  });
});
