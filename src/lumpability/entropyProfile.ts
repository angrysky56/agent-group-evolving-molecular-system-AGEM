/**
 * entropyProfile.ts — Compute embedding entropy profiles for text sets.
 *
 * Pure functions that bridge IEmbedder (from src/lcm/) with embeddingEntropy
 * (from src/soc/entropy.ts) to produce EntropyProfile snapshots.
 *
 * Used by LumpabilityAuditor to compare source entries vs summary nodes.
 *
 * Isolation invariant: imports from src/lcm/interfaces (IEmbedder, ITokenCounter)
 * and src/soc/entropy (embeddingEntropy, cosineSimilarity) only.
 */

import type { IEmbedder, ITokenCounter } from "../lcm/interfaces.js";
import { embeddingEntropy, cosineSimilarity } from "../soc/entropy.js";
import type { EntropyProfile } from "./interfaces.js";

// ---------------------------------------------------------------------------
// segmentForAudit
// ---------------------------------------------------------------------------

/** Most sentences embedded per side of one audit. */
const MAX_AUDIT_UNITS = 128;

/** Split texts into sentences, dropping pieces with no letters or digits. */
export function splitSentences(texts: readonly string[]): string[] {
  return texts
    .flatMap((text) => text.split(/(?<=[.!?])\s+|\n+/))
    .map((unit) => unit.trim())
    .filter((unit) => /[\p{L}\p{N}]/u.test(unit));
}

/**
 * segmentForAudit — split texts into the sentence units an audit compares.
 *
 * Entropy is a property of a SET of vectors, and one vector always has entropy
 * 0. Profiling a summary as a single text therefore scored every compaction as
 * total loss. Both sides must be cut into the same kind of unit for the ratio
 * to mean anything. Long inputs are sampled evenly to bound embedding cost.
 */
export function segmentForAudit(texts: readonly string[]): string[] {
  const units = splitSentences(texts);
  if (units.length <= MAX_AUDIT_UNITS) return units;
  const step = units.length / MAX_AUDIT_UNITS;
  return Array.from(
    { length: MAX_AUDIT_UNITS },
    (_, i) => units[Math.floor(i * step)]!,
  );
}

// ---------------------------------------------------------------------------
// computeEntropyProfile
// ---------------------------------------------------------------------------

/**
 * computeEntropyProfile — embed a set of texts and compute their entropy profile.
 *
 * Algorithm:
 *   1. Embed each text individually via IEmbedder.embed().
 *   2. Compute centroid = mean of all embeddings (element-wise average).
 *   3. Compute embedding entropy of the embedding matrix via embeddingEntropy().
 *   4. Count total tokens across all texts via ITokenCounter.
 *   5. Return EntropyProfile.
 *
 * @param texts - Array of text strings to profile.
 * @param embedder - Injectable IEmbedder (production: HF transformers, test: MockEmbedder).
 * @param tokenCounter - Injectable ITokenCounter (production: GptTokenCounter).
 * @returns EntropyProfile with entropy, centroid, count, totalTokens.
 */
export async function computeEntropyProfile(
  texts: readonly string[],
  embedder: IEmbedder,
  tokenCounter: ITokenCounter,
): Promise<EntropyProfile> {
  if (texts.length === 0) {
    return {
      entropy: 0,
      centroid: new Float64Array(0),
      count: 0,
      totalTokens: 0,
    };
  }

  // Step 1: Embed each text individually.
  let embeddings: Float64Array[] = [];
  if (embedder.embedBatch) {
    embeddings = await embedder.embedBatch([...texts]);
  } else {
    for (const text of texts) embeddings.push(await embedder.embed(text));
  }

  // Step 2: Compute centroid (element-wise mean).
  // Use the provider's own dimension: a fixed 384 silently dropped most of a
  // 768- or 2048-dimensional vector.
  const dimension = embeddings[0]!.length;
  const centroid = new Float64Array(dimension);
  for (const emb of embeddings) {
    for (let i = 0; i < dimension; i++) {
      centroid[i]! += emb[i]!;
    }
  }
  for (let i = 0; i < dimension; i++) {
    centroid[i]! /= embeddings.length;
  }

  // Step 3: Compute embedding entropy.
  const entropy = embeddingEntropy(embeddings);

  // Step 4: Count total tokens.
  let totalTokens = 0;
  for (const text of texts) {
    totalTokens += tokenCounter.countTokens(text);
  }

  return { entropy, centroid, count: texts.length, totalTokens };
}

// ---------------------------------------------------------------------------
// computeCentroidSimilarity
// ---------------------------------------------------------------------------

/**
 * computeCentroidSimilarity — cosine similarity between two EntropyProfile centroids.
 *
 * Measures semantic drift: how far the summary's "center of mass" has shifted
 * from the source entries' center of mass in embedding space.
 *
 * @param source - EntropyProfile of the source entries.
 * @param summary - EntropyProfile of the summary.
 * @returns Cosine similarity in [-1, 1]. 1.0 = no drift.
 */
export function computeCentroidSimilarity(
  source: EntropyProfile,
  summary: EntropyProfile,
): number {
  return cosineSimilarity(source.centroid, summary.centroid);
}
