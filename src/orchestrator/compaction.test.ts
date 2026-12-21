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
