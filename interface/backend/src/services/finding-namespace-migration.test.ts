import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  messageFromTranscript,
  planNamespaceMigration,
} from "./finding-namespace-migration.js";

const transcript = (message: string) =>
  `# AGEM run x\n\n## User message\n\n\`\`\`\n${message}\n\`\`\`\n\n## Trace\n`;
const finding = (id: string, memoryNamespace: string, runLogId = id) => ({
  id,
  runLogId,
  corpusId: "model-chosen-name",
  memoryNamespace,
});

describe("finding namespace migration", () => {
  let runs: string;
  beforeEach(async () => {
    runs = await mkdtemp(join(tmpdir(), "agem-runs-"));
  });
  afterEach(() => rm(runs, { recursive: true, force: true }));

  it("keeps code fences that belong to the message", () => {
    const message = "# A document heading\n\n```\ncode\n```\n\ntail";
    expect(messageFromTranscript(transcript(message))).toBe(message);
    expect(messageFromTranscript("no message here")).toBeNull();
  });

  it("moves only findings whose run message identifies a document", async () => {
    const doc = transcript("# Origin of the genetic code\n\nBody.");
    await writeFile(join(runs, "legacy.md"), doc);
    await writeFile(join(runs, "session.md"), doc);
    await writeFile(join(runs, "explicit.md"), doc);
    await writeFile(join(runs, "chat.md"), transcript("what did we find?"));

    const plan = await planNamespaceMigration(
      [
        finding("legacy", "model-chosen-name"),
        finding("session", "session:abc"),
        finding("explicit", "my-scope"),
        finding("chat", "session:def"),
        finding("missing", "session:ghi"),
        finding("traversal", "session:jkl", "../legacy"),
        finding("done", "corpus:already"),
      ],
      runs,
    );
    expect(plan.map(({ findingId, to }) => [findingId, to])).toEqual([
      ["legacy", "corpus:origin-of-the-genetic-code"],
      ["session", "corpus:origin-of-the-genetic-code"],
      ["explicit", undefined],
      ["chat", undefined],
      ["missing", undefined],
      ["traversal", undefined],
    ]);
  });
});
