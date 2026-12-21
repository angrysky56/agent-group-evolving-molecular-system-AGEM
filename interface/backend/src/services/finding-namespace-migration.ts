/**
 * Decide where findings stored before corpus-scoped namespaces belong.
 *
 * Older findings are filed under a model-chosen corpus id or a session id.
 * Recall now looks under `corpus:<identity>` and never crosses namespaces, so
 * they are unreachable from new runs. The run transcript holds the message each
 * finding came from, so the same resolver a live run uses can place it. A
 * similar-looking name is never treated as evidence.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { StoredFinding } from "./finding-store.js";
import { resolveMemoryNamespace } from "./glossary-store.js";

export interface NamespaceMove {
  findingId: string;
  from: string;
  /** Absent when the finding must stay where it is; `reason` says why. */
  to?: string;
  reason: string;
}

type MigratableFinding = Pick<
  StoredFinding,
  "id" | "runLogId" | "corpusId" | "memoryNamespace"
>;

/** The user message recorded in a run transcript (the logger caps its length). */
export function messageFromTranscript(markdown: string): string | null {
  const open = "## User message\n\n```\n";
  const start = markdown.indexOf(open);
  if (start === -1) return null;
  const end = markdown.indexOf("\n```\n\n## Trace", start);
  return end === -1 ? null : markdown.slice(start + open.length, end);
}

export async function planNamespaceMigration(
  findings: readonly MigratableFinding[],
  runsDirectory: string,
): Promise<NamespaceMove[]> {
  const moves: NamespaceMove[] = [];
  for (const finding of findings) {
    const from = finding.memoryNamespace?.trim() || finding.corpusId;
    if (from.startsWith("corpus:")) continue;
    const stay = (reason: string) =>
      moves.push({ findingId: finding.id, from, reason });

    // Anything else was named explicitly by a caller and is not ours to move.
    if (from !== finding.corpusId && !from.startsWith("session:")) {
      stay("explicitly chosen namespace");
      continue;
    }
    // The id becomes a file name, so accept only the logger's own shape.
    if (!/^[\w-]+$/.test(finding.runLogId)) {
      stay("unusable run-log id");
      continue;
    }
    let message: string | null;
    try {
      message = messageFromTranscript(
        await readFile(join(runsDirectory, `${finding.runLogId}.md`), "utf8"),
      );
    } catch {
      stay("run transcript not found");
      continue;
    }
    if (message === null) {
      stay("run transcript has no user message");
      continue;
    }
    const to = await resolveMemoryNamespace(message, "none");
    if (to.startsWith("corpus:")) {
      moves.push({
        findingId: finding.id,
        from,
        to,
        reason: "document identity in the run's message",
      });
    } else {
      stay("the run's message has no document identity");
    }
  }
  return moves;
}
