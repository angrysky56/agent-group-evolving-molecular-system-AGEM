/**
 * migrate-finding-namespaces.ts — make pre-corpus findings reachable again.
 *
 *   npx tsx scripts/migrate-finding-namespaces.ts [--apply]
 *
 * Without --apply it reports what would move and writes nothing. Stop the
 * backend before applying: it is the index's only other writer. The TypeDB
 * mirror is not touched; recall reads only the JSON index.
 */

import { copyFile, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { settings } from "../src/config.js";
import { planNamespaceMigration } from "../src/services/finding-namespace-migration.js";
import type { StoredFinding } from "../src/services/finding-store.js";

const base = settings.all.KNOWLEDGE_BASE_PATH;
const indexPath = join(base, "findings", "index.json");

async function main(): Promise<void> {
  const index = JSON.parse(await readFile(indexPath, "utf8")) as {
    findings: StoredFinding[];
  };
  const plan = await planNamespaceMigration(index.findings, join(base, "runs"));
  for (const move of plan) {
    console.log(
      `${move.findingId.slice(0, 8)}  ${move.from} -> ${move.to ?? "(stays)"}  [${move.reason}]`,
    );
  }
  const targets = new Map(
    plan.flatMap((move) =>
      move.to ? [[move.findingId, move.to] as const] : [],
    ),
  );
  if (!process.argv.includes("--apply")) {
    console.log(`\n${targets.size} finding(s) would move. Re-run with --apply.`);
    return;
  }
  if (targets.size === 0) return;

  for (const finding of index.findings) {
    finding.memoryNamespace = targets.get(finding.id) ?? finding.memoryNamespace;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${indexPath}.${stamp}.bak`;
  await copyFile(indexPath, backup);
  const temp = `${indexPath}.${stamp}.tmp`;
  await writeFile(temp, JSON.stringify(index), "utf8");
  await rename(temp, indexPath);
  console.log(`\nMoved ${targets.size} finding(s). Backup: ${backup}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
