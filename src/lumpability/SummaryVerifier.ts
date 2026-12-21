/**
 * SummaryVerifier.ts — does a summary say what its source says?
 *
 * The entropy audit measures how VARIED a summary is, so a summary of the wrong
 * document scores as well as a faithful one. This module compares content:
 *
 *   grounding — does each summary sentence have a close match in the source?
 *   coverage  — does each source sentence have a close match in the summary?
 *   claims    — does the matched source text contradict the sentence? Embeddings
 *               cannot see a reversed claim, so this step asks a language model.
 *
 * Problems get one repair attempt. A summary that still fails is rejected, which
 * costs only a later retry: the source entries stay in the ImmutableStore.
 *
 * Isolation: imports only from ../lcm/interfaces, ../soc/entropy and siblings.
 */

import type { ClaimToCheck, ICompressor, IEmbedder } from "../lcm/interfaces.js";
import { cosineSimilarity } from "../soc/entropy.js";
import { splitSentences } from "./entropyProfile.js";

// ---------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------

/**
 * Raw cosine scales differ between embedding models, so a fixed cutoff for one
 * is wrong for another. These sentences belong to no plausible source; how well
 * they match it is that model's noise floor, and scores are rescaled so that
 * 0 = no better than unrelated text and 1 = identical.
 *
 * The cutoffs below were measured on the four files in corpora/ with
 * nomic-embed-text and qwen3-embedding:0.6b. Of a faithful summary's sentences,
 * nine in ten scored 0.26-0.61 or better; summaries of another document had a
 * median of 0.08-0.33. Small sample; re-measure for very different material.
 */
const UNRELATED = [
  "Whisk the eggs with sugar until pale, then fold in the flour.",
  "The ferry leaves the harbour at half past six every morning.",
  "Her grandmother knitted the green scarf during a snowy winter.",
  "The striker scored twice before half time in heavy rain.",
  "Prune the roses in early spring, just above a healthy bud.",
  "The hotel pool is closed for cleaning on Tuesdays.",
  "He tuned the old guitar and restrung it before the wedding.",
  "Two buses were delayed by roadworks near the market square.",
] as const;

/** A summary sentence scoring below this has no real match in the source. */
export const GROUNDED_MIN = 0.3;
/** Reject when more than this share of the summary is ungrounded. */
export const MAX_UNGROUNDED_SHARE = 0.2;
/** Reject when more than this share would have to be cut as contradicted. */
export const MAX_REMOVED_SHARE = 0.2;
/** A source sentence scoring below this is offered back to the summarizer. */
export const COVERED_MIN = 0.2;

const MAX_SOURCE_UNITS = 1024;
const MAX_MISSING = 16;
/** Shorter pieces are headings and labels, not claims worth restoring. */
const MIN_MISSING_WORDS = 5;
const MAX_CLAIMS = 40;
const EVIDENCE_PER_CLAIM = 3;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface MatchReport {
  /** Mean rescaled best-match score of the summary's sentences. */
  readonly grounding: number;
  /** Mean rescaled best-match score of the source's sentences. */
  readonly coverage: number;
  /** Share of summary sentences below GROUNDED_MIN. */
  readonly ungroundedShare: number;
  /** Summary sentences below GROUNDED_MIN. */
  readonly ungrounded: readonly ClaimToCheck[];
  /** Source sentences below COVERED_MIN, worst first. */
  readonly missing: readonly string[];
  /** Summary sentences, each with the source text that matches it best. */
  readonly claims: readonly ClaimToCheck[];
}

export interface VerificationResult {
  readonly accepted: boolean;
  /** The summary to keep; differs from the input when it was repaired. */
  readonly content: string;
  /** Why it was rejected. */
  readonly reason?: string;
  readonly grounding: number;
  readonly coverage: number;
  readonly revised: boolean;
  /** Sentences cut because they still contradicted the source. */
  readonly removed: number;
  /** "unavailable" = wanted, but the model gave no usable answer. */
  readonly claimCheck: "done" | "unavailable" | "off";
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

const mean = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

/** Evenly spaced selection of at most `max` items. */
function sample<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return [...items];
  const step = items.length / max;
  return Array.from({ length: max }, (_, i) => items[Math.floor(i * step)]!);
}

/** Embedded source, reusable across the original summary and its revision. */
export class SourceMatcher {
  private constructor(
    private readonly embedder: IEmbedder,
    private readonly text: string,
    private readonly units: readonly string[],
    private readonly vectors: readonly Float64Array[],
    private readonly noise: number,
  ) {}

  static async create(
    sourceTexts: readonly string[],
    embedder: IEmbedder,
  ): Promise<SourceMatcher> {
    let units = splitSentences(sourceTexts);
    // Join neighbours in very long sources. Sampling would leave gaps, and
    // sentences summarizing a gap would look invented.
    if (units.length > MAX_SOURCE_UNITS) {
      const size = Math.ceil(units.length / MAX_SOURCE_UNITS);
      units = Array.from({ length: Math.ceil(units.length / size) }, (_, i) =>
        units.slice(i * size, (i + 1) * size).join(" "),
      );
    }
    const vectors = await embedAll([...units, ...UNRELATED], embedder);
    const source = vectors.slice(0, units.length);
    const noise = mean(
      vectors.slice(units.length).map((probe) => best(probe, source)),
    );
    return new SourceMatcher(
      embedder,
      normalize(sourceTexts.join(" ")),
      units,
      source,
      Math.min(noise, 0.99),
    );
  }

  async match(summary: string): Promise<MatchReport> {
    const units = splitSentences([summary]);
    if (units.length === 0 || this.units.length === 0) {
      return { grounding: 0, coverage: 0, ungroundedShare: 1, ungrounded: [], missing: [], claims: [] };
    }
    const vectors = await embedAll(units, this.embedder);
    const similarity = vectors.map((v) =>
      this.vectors.map((s) => cosineSimilarity(v, s)),
    );
    const summaryText = normalize(summary);

    // Copied text is grounded by definition, even when cut mid-sentence.
    const grounding = units.map((unit, i) =>
      this.text.includes(normalize(unit))
        ? 1
        : this.#rescale(Math.max(...similarity[i]!)),
    );
    const coverage = this.units.map((unit, j) =>
      summaryText.includes(normalize(unit))
        ? 1
        : this.#rescale(Math.max(...similarity.map((row) => row[j]!))),
    );

    const claims = units.map((claim, i) => ({
      claim,
      evidence: this.#evidence(similarity[i]!),
    }));

    return {
      grounding: mean(grounding),
      coverage: mean(coverage),
      ungroundedShare:
        grounding.filter((g) => g < GROUNDED_MIN).length / units.length,
      missing: coverage
        .map((score, j) => ({ score, unit: this.units[j]! }))
        .filter(
          ({ score, unit }) =>
            score < COVERED_MIN && unit.split(/\s+/).length >= MIN_MISSING_WORDS,
        )
        .sort((a, b) => a.score - b.score)
        .slice(0, MAX_MISSING)
        .map(({ unit }) => unit),
      ungrounded: claims.filter((_, i) => grounding[i]! < GROUNDED_MIN),
      // A copied sentence cannot contradict its source.
      claims: claims.filter(({ claim }) => !this.text.includes(normalize(claim))),
    };
  }

  #rescale(similarity: number): number {
    return Math.max(0, (similarity - this.noise) / (1 - this.noise));
  }

  /**
   * The best-matching source sentences with a neighbour on each side, in
   * reading order. Hard-wrapped text is split mid-sentence, and a fragment that
   * lost its "nothing" or "not" reads as the opposite of what it says.
   */
  #evidence(row: readonly number[]): string[] {
    const chosen = new Set(
      row
        .map((score, j) => ({ score, j }))
        .sort((a, b) => b.score - a.score)
        .slice(0, EVIDENCE_PER_CLAIM)
        .flatMap(({ j }) => [j - 1, j, j + 1]),
    );
    const passages: string[] = [];
    let previous = -2;
    for (const [j, unit] of this.units.entries()) {
      if (!chosen.has(j)) continue;
      if (j === previous + 1) passages[passages.length - 1] += ` ${unit}`;
      else passages.push(unit);
      previous = j;
    }
    return passages;
  }
}

async function embedAll(
  texts: string[],
  embedder: IEmbedder,
): Promise<Float64Array[]> {
  if (embedder.embedBatch) return embedder.embedBatch(texts);
  const vectors: Float64Array[] = [];
  for (const text of texts) vectors.push(await embedder.embed(text));
  return vectors;
}

function best(vector: Float64Array, others: readonly Float64Array[]): number {
  return others.reduce((m, o) => Math.max(m, cosineSimilarity(vector, o)), 0);
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/**
 * verifySummary — check a summary, repair it once if needed, and decide.
 *
 * Three model steps at most: claim check, revision, and a check of the
 * revision. Sentences still flagged after that are cut rather than failing the
 * whole summary: small models raise false alarms, and losing a sentence is
 * cheap when the source is kept.
 */
export async function verifySummary(
  summary: string,
  sourceTexts: readonly string[],
  embedder: IEmbedder,
  compressor: ICompressor | undefined,
  options: { claimCheck: boolean; signal?: AbortSignal },
): Promise<VerificationResult> {
  const source = await SourceMatcher.create(sourceTexts, embedder);
  const report = await source.match(summary);

  if (report.ungroundedShare > MAX_UNGROUNDED_SHARE) {
    return {
      accepted: false,
      content: summary,
      reason: `${Math.round(report.ungroundedShare * 100)}% of its sentences match nothing in the source`,
      grounding: report.grounding,
      coverage: report.coverage,
      revised: false,
      removed: 0,
      claimCheck: "off",
    };
  }

  /** Contradicted claims, or null when the model gave no usable answer. */
  const findWrong = async (
    claims: readonly ClaimToCheck[],
  ): Promise<ClaimToCheck[] | null> => {
    options.signal?.throwIfAborted();
    if (claims.length === 0) return [];
    const picked = sample(claims, MAX_CLAIMS);
    const wrong = await compressor!.findContradictions!(picked);
    return wrong && picked.filter((_, i) => wrong.includes(i));
  };

  const canCheck = options.claimCheck && !!compressor?.findContradictions;
  const firstCheck = canCheck ? await findWrong(report.claims) : [];

  // What will be committed: text, its match report, and claims known wrong.
  let content = summary;
  let kept = report;
  let wrong = firstCheck ?? [];
  let revised = false;

  const toFix = [...new Set([...wrong, ...report.ungrounded])];
  if (compressor?.revise && (toFix.length > 0 || report.missing.length > 0)) {
    options.signal?.throwIfAborted();
    const revision = await compressor.revise(summary, {
      missing: report.missing,
      wrong: toFix,
    });
    const sourceLength = sourceTexts.reduce((n, t) => n + t.length, 0);
    if (revision && revision !== summary && revision.length < sourceLength) {
      const after = await source.match(revision);
      // A revision may fix one thing and break another; it must earn its place.
      const better =
        after.ungroundedShare <= MAX_UNGROUNDED_SHARE &&
        (toFix.length > 0 || after.coverage >= report.coverage);
      // New sentences can be wrong too. An unchecked revision is not used when
      // checking was asked for.
      const wrongAfter = better && canCheck ? await findWrong(after.claims) : [];
      if (better && wrongAfter !== null) {
        content = revision;
        kept = after;
        wrong = wrongAfter;
        revised = true;
      }
    }
  }

  const removedShare = wrong.length / Math.max(1, splitSentences([content]).length);
  const accepted = removedShare <= MAX_REMOVED_SHARE;
  if (accepted) {
    for (const { claim } of wrong) content = content.replace(claim, () => "");
    content = content.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  }
  return {
    accepted,
    content,
    ...(accepted
      ? {}
      : {
          reason:
            `${wrong.length} of its sentences contradict the source, ` +
            `e.g. "${wrong[0]!.claim.slice(0, 160)}"`,
        }),
    grounding: kept.grounding,
    coverage: kept.coverage,
    revised,
    removed: accepted ? wrong.length : 0,
    claimCheck: !canCheck ? "off" : firstCheck === null && !revised ? "unavailable" : "done",
  };
}
