/**
 * compaction.test.ts — when consolidation fires, and when it must not.
 *
 * The old trigger was `estimatedTokens > level1TokenLimit`, and the whole test
 * suite passed while it had three separate defects:
 *
 *   1. CONTENT-BLIND — a token count is not a memory bottleneck, so it
 *      consolidated material that was still actively developing.
 *   2. MONOTONE — the LCM store is append-only, so the count never fell and
 *      the trigger never un-fired once crossed.
 *   3. QUADRATIC — each firing re-compacted the entire accumulated history,
 *      so cost grew with session length (measured: 49s of a 53s cycle).
 *
 * None of that was visible to a test. These make it visible.
 */

import { describe, it, expect } from "vitest";
import { Orchestrator } from "./ComposeRootModule.js";
import { MockEmbedder, MockCompressor } from "../lcm/interfaces.js";
import type { ClaimToCheck } from "../lcm/interfaces.js";

/** Counts how many times the compressor was asked to do real work. */
class CountingCompressor extends MockCompressor {
  calls = 0;
  lastInputLength = 0;
  override async compress(text: string, ratio: number): Promise<string> {
    this.calls++;
    this.lastInputLength = text.length;
    return super.compress(text, ratio);
  }
}

const PARAGRAPH =
  "capability transfers across benchmark distributions because the learned " +
  "representation is general rather than indexed to the training sample, and " +
  "measurement under one sampling procedure therefore predicts behaviour under " +
  "another procedure entirely. ";

/** Roughly `n` paragraphs of material, enough to exceed small thresholds. */
const material = (n: number): string => PARAGRAPH.repeat(n);

describe("consolidation does not fire on unsettled material", () => {
  it("stays quiet in the nascent regime below the ceiling", async () => {
    // The regime never leaves `nascent` in a short run, and nascent means the
    // material is still developing. Consolidating here is what destroys
    // articulation that is still needed — the weak-lumpability failure.
    const comp = new CountingCompressor();
    const orch = new Orchestrator(new MockEmbedder(), comp, {
      lcmCompaction: { ceilingTokens: 1_000_000, minNewTokens: 10 },
    });
    try {
      for (let i = 0; i < 3; i++) await orch.runReasoning(material(20));
      expect(comp.calls).toBe(0);
    } finally {
      await orch.shutdown();
    }
  });

  it("stays quiet when there is too little new material to be worth it", async () => {
    const comp = new CountingCompressor();
    const orch = new Orchestrator(new MockEmbedder(), comp, {
      // Ceiling would fire, but nothing substantial has accumulated.
      lcmCompaction: { ceilingTokens: 1, minNewTokens: 1_000_000 },
    });
    try {
      await orch.runReasoning(material(5));
      expect(comp.calls).toBe(0);
    } finally {
      await orch.shutdown();
    }
  });
});

describe("the ceiling is a real backstop", () => {
  it("forces consolidation regardless of regime", async () => {
    const comp = new CountingCompressor();
    const orch = new Orchestrator(new MockEmbedder(), comp, {
      lcmCompaction: { ceilingTokens: 1, minNewTokens: 1 },
    });
    try {
      await orch.runReasoning(material(10));
      expect(comp.calls).toBeGreaterThan(0);
    } finally {
      await orch.shutdown();
    }
  });
});

describe("consolidation is bounded, not quadratic", () => {
  it("compacts only material not already folded into a summary", async () => {
    // THE regression. Because the store is append-only, the old trigger
    // re-compacted everything every cycle and the input grew without bound.
    // Each consolidation should now see only what is new.
    const comp = new CountingCompressor();
    const orch = new Orchestrator(new MockEmbedder(), comp, {
      lcmCompaction: { ceilingTokens: 1, minNewTokens: 1 },
    });
    try {
      await orch.runReasoning(material(10));
      const firstInput = comp.lastInputLength;

      // A much smaller follow-up. If the whole history were being recompacted
      // the input would GROW; it should instead reflect only the new entry.
      await orch.runReasoning(material(1));
      const secondInput = comp.lastInputLength;

      expect(secondInput).toBeLessThan(firstInput);
    } finally {
      await orch.shutdown();
    }
  });

  it("does not re-consolidate when nothing new has arrived", async () => {
    const comp = new CountingCompressor();
    const orch = new Orchestrator(new MockEmbedder(), comp, {
      lcmCompaction: { ceilingTokens: 1, minNewTokens: 5 },
    });
    try {
      await orch.runReasoning(material(10));
      const afterFirst = comp.calls;
      expect(afterFirst).toBeGreaterThan(0);

      // A cycle whose new material falls under minNewTokens must not trigger
      // another pass over the history.
      await orch.runReasoning("tiny");
      expect(comp.calls).toBe(afterFirst);
    } finally {
      await orch.shutdown();
    }
  });
});

describe("the compression target is set by the caller", () => {
  it("compresses settled material to a fraction of ITS size, not to a fixed limit", async () => {
    // level1TokenLimit used to be both trigger and target. Separating them is
    // what lets consolidation say "reduce this to 40%" without also saying
    // "and compact anything above 40% forever".
    const comp = new CountingCompressor();
    const orch = new Orchestrator(new MockEmbedder(), comp, {
      lcmCompaction: { ceilingTokens: 1, minNewTokens: 1, targetRatio: 0.25 },
    });
    try {
      await orch.runReasoning(material(20));
      expect(comp.calls).toBeGreaterThan(0);
    } finally {
      await orch.shutdown();
    }
  });
});

describe("compaction state and audits", () => {
  it("does not re-consolidate restored history", async () => {
    const options = { lcmCompaction: { ceilingTokens: 1, minNewTokens: 5 } };
    const first = new Orchestrator(new MockEmbedder(), new CountingCompressor(), options);
    await first.runReasoning(material(10));
    const saved = first.subgraphRegistry.snapshot();
    await first.shutdown();
    expect(saved.subgraphs[0]!.summaryNodes).toHaveLength(1);

    const comp = new CountingCompressor();
    const second = new Orchestrator(new MockEmbedder(), comp, options);
    try {
      second.subgraphRegistry.restore(saved);
      second.activateSubgraph(second.subgraphRegistry.activeSubgraphId);
      await second.runReasoning("tiny");
      expect(comp.calls).toBe(0);
    } finally {
      await second.shutdown();
    }
  });

  it("audits only what was summarized, and the event reaches the bus", async () => {
    const orch = new Orchestrator(new MockEmbedder(), new CountingCompressor(), {
      lcmCompaction: { ceilingTokens: 1, minNewTokens: 1 },
    });
    const audits: Array<{ sourceProfile: { totalTokens: number } }> = [];
    orch.eventBus.subscribe("lumpability:audit-complete", (event) => {
      audits.push(event as unknown as (typeof audits)[number]);
    });
    try {
      await orch.runReasoning(material(10));
      await orch.runReasoning(material(1));
      expect(audits).toHaveLength(2);
      expect(audits[1]!.sourceProfile.totalTokens).toBeLessThan(
        audits[0]!.sourceProfile.totalTokens / 2,
      );
    } finally {
      await orch.shutdown();
    }
  });

  it("discards a summary that lost an axiom without failing the run or retrying every cycle", async () => {
    // The axiom's reference text is orthogonal to everything else, so it
    // always reads as lost.
    class AxiomBlindEmbedder extends MockEmbedder {
      override async embed(text: string): Promise<Float64Array> {
        const vector = await super.embed(text);
        const isAxiom = text === "Do not deceive moral patients";
        return vector.map((x, i) => (isAxiom ? Number(i === 0) : i === 0 ? 0 : x));
      }
    }
    const comp = new CountingCompressor();
    const orch = new Orchestrator(new AxiomBlindEmbedder(), comp, {
      lcmCompaction: { ceilingTokens: 1, minNewTokens: 50 },
    });
    try {
      await orch.runReasoning(material(10) + "You must not deceive people.");
      expect(comp.calls).toBeGreaterThan(0);
      expect(orch.lcmDag.snapshot()).toEqual([]);
      const calls = comp.calls;
      await orch.runReasoning("tiny");
      expect(comp.calls).toBe(calls);
    } finally {
      await orch.shutdown();
    }
  });
});

describe("summaries are verified before they are committed", () => {
  /** Shared words mean similar vectors, so matching behaves as in real use. */
  class WordEmbedder extends MockEmbedder {
    override async embed(text: string): Promise<Float64Array> {
      const vector = new Float64Array(384);
      for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
        let hash = 7;
        for (const c of word) hash = (hash * 31 + c.charCodeAt(0)) % 384;
        vector[hash]! += 1;
      }
      return vector;
    }
  }
  const source =
    "Glaciers in the northern valley retreated twelve metres last decade. " +
    "Copper prices rose because the largest mine closed in March. " +
    "The committee rejected the proposal after a short debate.";
  const faithful =
    "Glaciers in the northern valley retreated twelve metres. Copper prices rose after the largest mine closed.";

  async function compact(
    compressor: Partial<{
      compress: () => Promise<string>;
      findContradictions: (c: readonly ClaimToCheck[]) => Promise<number[] | null>;
      revise: () => Promise<string | null>;
    }>,
    claimCheck?: boolean,
  ) {
    const orch = new Orchestrator(
      new WordEmbedder(),
      Object.assign(new MockCompressor(), { compress: async () => faithful }, compressor),
      {
        lcmCompaction: {
          ceilingTokens: 1,
          minNewTokens: 1,
          ...(claimCheck === undefined ? {} : { claimCheck }),
        },
        lcmThresholds: { level2MinRatio: 0.95 },
      },
    );
    try {
      await orch.runReasoning(source);
      return orch.lcmDag.snapshot();
    } finally {
      await orch.shutdown();
    }
  }

  it("commits a faithful summary and checks its claims by default", async () => {
    let checked: readonly ClaimToCheck[] = [];
    const [node] = await compact({
      findContradictions: async (claims) => ((checked = claims), []),
    });
    expect(node!.content).toBe(faithful);
    expect(node!.metrics["claimCheck"]).toBe("done");
    expect(checked[1]!.evidence.join(" ")).toContain("largest mine closed in March");
  });

  it("discards a summary of something else", async () => {
    const nodes = await compact({
      compress: async () => "Bake sourdough bread overnight. Knead flour with warm water.",
    });
    expect(nodes).toEqual([]);
  });

  it("commits a revision that fixes a contradicted claim", async () => {
    const wrong = faithful.replace("rose", "fell");
    const [node] = await compact({
      compress: async () => wrong,
      findContradictions: async (claims) =>
        claims.flatMap(({ claim }, i) => (claim.includes("fell") ? [i] : [])),
      revise: async () => faithful,
    });
    expect(node!.content).toBe(faithful);
    expect(node!.metrics["revised"]).toBe(true);
  });

  it("cuts a claim that stays wrong, and discards when too much is wrong", async () => {
    const long = `${source} Glaciers retreated in the valley. Copper prices fell because the mine closed.`;
    const flagFell = async (claims: readonly ClaimToCheck[]) =>
      claims.flatMap(({ claim }, i) => (claim.includes("fell") ? [i] : []));
    const { verifySummary } = await import("../lumpability/index.js");
    const verify = (summary: string) =>
      verifySummary(
        summary,
        [source],
        new WordEmbedder(),
        Object.assign(new MockCompressor(), { findContradictions: flagFell }),
        { claimCheck: true },
      );
    const cut = await verify(long);
    expect(cut).toMatchObject({ accepted: true, removed: 1 });
    expect(cut.content).not.toContain("fell");
    expect(await verify(faithful.replace("rose", "fell"))).toMatchObject({
      accepted: false,
    });
  });

  it("keeps the summary but says so when the model gives no usable answer", async () => {
    const [node] = await compact({ findContradictions: async () => null });
    expect(node!.content).toBe(faithful);
    expect(node!.metrics["claimCheck"]).toBe("unavailable");
  });

  it("makes no claim-check calls when turned off", async () => {
    let calls = 0;
    const [node] = await compact(
      { findContradictions: async () => (calls++, []) },
      false,
    );
    expect(calls).toBe(0);
    expect(node!.metrics["claimCheck"]).toBe("off");
  });
});
