/**
 * ComposeRootModule.ts
 *
 * ORCH-05: Orchestrator composition root — the sole module that imports from
 * src/sheaf, src/lcm, src/tna, and src/soc simultaneously.
 *
 * Purpose: Instantiate all four subsystem modules with shared dependencies,
 * wire their event emissions through the central EventBus, add obstruction-driven
 * reconfiguration via ObstructionHandler, and expose runReasoning() as the full
 * pipeline entry point.
 *
 * Architecture invariant: This is the ONLY file in the repository that imports
 * from multiple Phase 1-4 modules. Module isolation is statically verified by
 * src/orchestrator/isolation.test.ts.
 *
 * Imports (by module):
 *   sheaf: CellularSheaf, CohomologyAnalyzer
 *   lcm:   LCMClient, ImmutableStore, EmbeddingCache, IEmbedder
 *   tna:   Preprocessor, CooccurrenceGraph, LouvainDetector, CentralityAnalyzer, GapDetector
 *   soc:   SOCTracker, SOCInputs
 *   orch:  EventBus, OrchestratorState, OrchestratorStateManager, ObstructionHandler
 */

import { Matrix as MlMatrix, SingularValueDecomposition } from "ml-matrix";

// ---------------------------------------------------------------------------
// Sheaf module imports
// ---------------------------------------------------------------------------
import {
  CellularSheaf,
  CohomologyAnalyzer,
  computeCohomology,
  buildFlatSheaf,
} from "../sheaf/index.js";

import {
  LCMClient,
  ImmutableStore,
  EmbeddingCache,
  GptTokenCounter,
  ContextDAG,
  SummaryIndex,
  EscalationProtocol,
  MockCompressor,
  SubgraphRegistry,
} from "../lcm/index.js";
import type {
  IEmbedder,
  SummaryNode,
  LCMEntry,
  EscalationLevel,
  EscalationResult,
  ICompressor,
  Subgraph,
} from "../lcm/index.js";
import { cosineSimilarity } from "../lcm/LCMGrep.js";
import type {
  VertexId,
  EdgeId,
  SheafVertex,
  SheafEdge,
  CohomologyResult,
} from "../types/index.js";
import { uuidv7 } from "uuidv7";

// ---------------------------------------------------------------------------
// Lumpability module imports
// ---------------------------------------------------------------------------
import {
  LumpabilityAuditor,
  EmbeddingVKChecker,
  AxiomLossError,
  verifySummary,
} from "../lumpability/index.js";

// ---------------------------------------------------------------------------
// Evolution module imports
// ---------------------------------------------------------------------------
import { PriceEvolver } from "../evolution/index.js";

// ---------------------------------------------------------------------------
// TNA module imports
// ---------------------------------------------------------------------------
import {
  Preprocessor,
  CooccurrenceGraph,
  LouvainDetector,
  CentralityAnalyzer,
  GapDetector,
  CatalystQuestionGenerator,
  LayoutComputer,
  CommunitySummarizer,
} from "../tna/index.js";

// ---------------------------------------------------------------------------
// SOC module imports
// ---------------------------------------------------------------------------
import { SOCTracker } from "../soc/index.js";
import type { SOCInputs } from "../soc/index.js";

// ---------------------------------------------------------------------------
// Orchestrator internal imports
// ---------------------------------------------------------------------------
import { EventBus } from "./EventBus.js";
import {
  OrchestratorState,
  OrchestratorStateManager,
} from "./OrchestratorState.js";
import type { StateChangeEvent } from "./OrchestratorState.js";
import { ObstructionHandler } from "./ObstructionHandler.js";
import { VdWAgentSpawner } from "./VdWAgentSpawner.js";
import type { AnyEvent } from "./interfaces.js";

export interface ReasoningCycleOptions {
  /** Independently embedded LCM material for one conceptual-section cycle. */
  lcmEntries?: readonly string[];
  /** Sectioned runs defer construction so the registry sheaf is built once. */
  buildSheaf?: boolean;
  /** Sectioned runs defer the corpus-level sheaf verdict until the last cycle. */
  analyzeSheaf?: boolean;
}

// ---------------------------------------------------------------------------
// Orchestrator class
// ---------------------------------------------------------------------------

/**
 * Orchestrator — composition root for the AGEM system.
 *
 * Wires all four AGEM modules (Sheaf, LCM, TNA, SOC) under a single coordinator.
 * Manages the full reasoning pipeline, routes all events through the central
 * EventBus, and responds to topological obstructions by spawning gapDetector
 * agents to fill semantic voids.
 *
 * Usage:
 *   const embedder: IEmbedder = new MyEmbedder();
 *   const orchestrator = new Orchestrator(embedder);
 *   await orchestrator.runReasoning('What is the relationship between X and Y?');
 *   console.log('Iteration count:', orchestrator.getIterationCount());
 *   console.log('State:', orchestrator.getState());
 *   await orchestrator.shutdown();
 *
 * Lifecycle:
 *   1. Constructor: instantiate all 11 components, wire events
 *   2. runReasoning(prompt): execute full pipeline per iteration
 *   3. shutdown(): placeholder for resource cleanup (Phase 6+)
 */
export class Orchestrator {
  // -------------------------------------------------------------------------
  // Public readonly properties — all components accessible for testing
  // -------------------------------------------------------------------------

  /** Central event bus: all module events route through this coordinator. */
  readonly eventBus: EventBus;

  /** Sheaf data structure: tracks agent stalk sections and restriction maps. */
  readonly sheaf!: CellularSheaf;

  /**
   * False until `buildSheafFromRegistry()` has replaced the placeholder sheaf.
   *
   * `sheaf` is initialised to `buildFlatSheaf(2, 1)` — a two-vertex stub — and
   * only becomes the real subgraph sheaf when a cycle reaches step 6. Cohomology
   * of the stub is a well-formed number that means nothing, so any consumer
   * reporting H⁰/H¹ must be able to tell the two apart. Restoring a persisted
   * TNA graph does NOT build the sheaf, so "the graph has nodes" is not a valid
   * proxy for "the sheaf is real".
   */
  readonly sheafBuiltFromRegistry: boolean = false;

  /** False while sectioned ingestion deliberately defers the corpus verdict. */
  readonly sheafAnalyzedFromRegistry: boolean = false;

  /** Last registry-sheaf construction failure; null after mutation or success. */
  readonly sheafBuildError: string | null = null;

  /** Cohomology analyzer: computes H^0/H^1 from sheaf and emits obstruction events. */
  readonly cohomologyAnalyzer!: CohomologyAnalyzer;

  /** Subgraph registry managing named subgraphs. */
  readonly subgraphRegistry!: SubgraphRegistry;

  /** LCM client: append-only context store with embedding caching. */
  readonly lcmClient!: LCMClient;

  /** Context DAG: tracks pointers from summary nodes to original entries. */
  readonly lcmDag!: ContextDAG;

  /** Escalation protocol: handles multi-level context compression. */
  readonly lcmEscalation!: EscalationProtocol;

  /** TNA text preprocessor: lemmatization + TF-IDF pipeline. */
  readonly tnaPreprocessor!: Preprocessor;

  /** TNA co-occurrence graph: 4-gram weighted semantic network. */
  readonly tnaGraph!: CooccurrenceGraph;

  /** TNA Louvain community detector: deterministic community partitioning. */
  readonly tnaLouvain!: LouvainDetector;

  /** TNA centrality analyzer: betweenness centrality for bridge node identification. */
  readonly tnaCentrality!: CentralityAnalyzer;

  /** TNA gap detector: structural gap detection with topological metrics. */
  readonly tnaGapDetector!: GapDetector;

  /** TNA catalyst question generator: gap-targeted question generation (Phase 6, TNA-07). */
  readonly tnaCatalystGenerator!: CatalystQuestionGenerator;

  /** TNA layout computer: ForceAtlas2 visualization layout for semantic graph (Phase 6, TNA-08). */
  readonly tnaLayout!: LayoutComputer;

  /** Community summarizer: aggregates word-level nodes into named concept communities. */
  readonly tnaSummarizer!: CommunitySummarizer;

  /** SOC tracker: computes all five SOC metrics and detects phase transitions. */
  readonly socTracker!: SOCTracker;

  /** State manager: tracks NORMAL/OBSTRUCTED/CRITICAL operational modes. */
  readonly stateManager: OrchestratorStateManager;

  /** Obstruction handler: H^1 detection → gapDetector agent spawn pipeline. */
  readonly obstructionHandler!: ObstructionHandler;

  /** Lumpability auditor: detects information loss at LCM compaction boundaries. */
  readonly lumpabilityAuditor!: LumpabilityAuditor;

  /** Price evolver: evolutionary feedback via the Price equation on TNA graph edges. */
  readonly priceEvolver!: PriceEvolver;

  // -------------------------------------------------------------------------
  // Private fields
  // -------------------------------------------------------------------------

  /** Counter incremented each time runReasoning() is called. */
  #iterationCounter: number = 0;

  /** Previous SOC inputs for reference (unused in Phase 5, ready for Phase 6). */
  #previousSocInputs: SOCInputs | null = null;

  /** Cached node embeddings — persists across iterations, only new nodes are embedded. */
  #nodeEmbeddings: Map<string, Float64Array> = new Map();

  /** Injected embedder reference for node-level embedding computation. */
  #embedder: IEmbedder;

  /** Injected compressor reference for reflection generation. */
  #compressor: ICompressor | null = null;

  /** Max reasoning steps per VdW agent (configurable via constructor options). */
  #vdwAgentMaxIterations: number | undefined;

  // -------------------------------------------------------------------------
  // Constructor
  // -------------------------------------------------------------------------

  /**
   * Create an Orchestrator instance wiring all four AGEM modules.
   *
   * @param embedder - IEmbedder implementation injected for LCM embedding cache.
   *                   Must implement embed(text: string): Promise<Float64Array>.
   *                   MockEmbedder from src/lcm/interfaces.ts can be used in tests.
   * @param compressor - Optional ICompressor implementation injected for LCM escalation compression.
   *                     MockCompressor is used by default if not provided.
   * @param options - Optional engine tuning.
   * @param options.vdwAgentMaxIterations - Max reasoning steps per VdW agent before
   *                                        self-termination. Overrides the hardcoded default (15).
   *                                        Set via VDW_AGENT_MAX_ITERATIONS in .env.
   */
  constructor(
    embedder: IEmbedder,
    compressor?: ICompressor,
    options?: {
      vdwAgentMaxIterations?: number;
      /** Overrides for LCM escalation thresholds; see #initLcm. */
      embeddingModel?: string;
      lcmThresholds?: Partial<{
        level1TokenLimit: number;
        level2MinRatio: number;
        level3KTokens: number;
        coherenceSimilarityThreshold: number;
      }>;
      /** Overrides for when consolidation fires; see runReasoning. */
      lcmCompaction?: Partial<{
        ceilingTokens: number;
        minNewTokens: number;
        targetRatio: number;
        /** Ask the compressor model whether a summary contradicts its source. */
        claimCheck: boolean;
      }>;
    },
  ) {
    this.eventBus = new EventBus();
    this.#embedder = embedder;
    this.#vdwAgentMaxIterations = options?.vdwAgentMaxIterations;
    this.#lcmThresholdOverrides = options?.lcmThresholds;
    if (options?.lcmCompaction?.ceilingTokens !== undefined) {
      this.#lcmCompactionCeilingTokens = options.lcmCompaction.ceilingTokens;
    }
    if (options?.lcmCompaction?.minNewTokens !== undefined) {
      this.#lcmCompactionMinNewTokens = options.lcmCompaction.minNewTokens;
    }
    if (options?.lcmCompaction?.targetRatio !== undefined) {
      this.#lcmCompactionTargetRatio = options.lcmCompaction.targetRatio;
    }
    this.#lcmClaimCheck = options?.lcmCompaction?.claimCheck ?? true;

    this.#initLcm(embedder, compressor, options?.embeddingModel);
    this.#initSheaf();
    this.#initTna();
    this.#initSoc();
    this.#initLumpability(embedder);
    this.#initEvolution();
    this.stateManager = new OrchestratorStateManager(this.eventBus);
    this.#initOrchestration();

    this.#wireEventBus();
    this.#registerDefaultSubscribers();
  }

  // -------------------------------------------------------------------------
  // Private: event wiring
  // -------------------------------------------------------------------------

  /**
   * Wire CohomologyAnalyzer, SOCTracker, and StateManager events to the central EventBus.
   *
   * CohomologyAnalyzer extends EventEmitter — its events are forwarded via .on() callbacks.
   * SOCTracker extends EventEmitter — same pattern.
   * StateManager emits via EventBus directly (already wired in its constructor).
   */
  #wireEventBus(): void {
    this.#wireCohomologyEvents();
    this.#wireSocEvents();
    this.#wireTnaEvents();
    this.#wireStateEvents();
    this.#wireLumpabilityEvents();
    this.#wireEvolutionEvents();
  }

  #wireCohomologyEvents(): void {
    this.cohomologyAnalyzer.on("sheaf:consensus-reached", (event: AnyEvent) => {
      void this.eventBus.emit(event);
    });

    this.cohomologyAnalyzer.on(
      "sheaf:h1-obstruction-detected",
      (event: AnyEvent) => {
        void this.eventBus.emit(event);

        const h1Dimension =
          (event as { h1Dimension?: number }).h1Dimension ?? 0;
        this.stateManager.updateMetrics(h1Dimension);
        this.obstructionHandler.updateH1ForSpawner(h1Dimension);
      },
    );
  }

  #wireSocEvents(): void {
    this.socTracker.on("soc:metrics", (event: AnyEvent) => {
      void this.eventBus.emit(event);
    });

    this.socTracker.on("phase:transition", (event: AnyEvent) => {
      void this.eventBus.emit(event);
    });

    this.socTracker.on("regime:classification", (event: AnyEvent) => {
      void this.eventBus.emit(event);
    });

    this.eventBus.subscribe("regime:classification", (event: AnyEvent) => {
      const regimeEvent = event as unknown as { regime: string };
      // Compaction gates on this: consolidate what has settled, not what is
      // merely long. See the decision block in runReasoning.
      this.#currentRegime = regimeEvent.regime;
      this.obstructionHandler.updateRegime(regimeEvent.regime);
    });

    this.socTracker.on("soc:system1-early-convergence", (event: AnyEvent) => {
      void this.eventBus.emit(event);
    });
  }

  #wireTnaEvents(): void {
    this.tnaCentrality.on(
      "tna:centrality-change-detected",
      (event: AnyEvent) => {
        void this.eventBus.emit(event);
      },
    );
    this.tnaCentrality.on("tna:topology-reorganized", (event: AnyEvent) => {
      void this.eventBus.emit(event);
    });

    this.eventBus.subscribe("regime:classification", (event: AnyEvent) => {
      const regimeEvent = event as unknown as { regime: string };
      this.tnaCentrality.adjustInterval(regimeEvent.regime);
    });

    this.tnaLayout.on("tna:layout-updated", (event: AnyEvent) => {
      void this.eventBus.emit(event);
    });

    this.eventBus.subscribe("regime:classification", (event: AnyEvent) => {
      const regimeEvent = event as unknown as { regime: string };
      this.tnaLayout.adjustInterval(regimeEvent.regime);
    });
  }

  #wireStateEvents(): void {
    this.eventBus.subscribe("orch:state-changed", (event) => {
      const stateEvent = event as unknown as StateChangeEvent;
      console.log(
        `[ORCH] Iteration ${this.#iterationCounter}: State transition to ` +
          `${stateEvent.newState} (reason: ${stateEvent.reason})`,
      );
    });
  }

  /**
   * #wireLumpabilityEvents — forward lumpability auditor events to EventBus.
   *
   * PriceEvolver and the dashboard consume 'lumpability:weak-compression'.
   * No automatic recovery is needed: compaction never removes source entries.
   */
  #wireLumpabilityEvents(): void {
    this.lumpabilityAuditor.on(
      "lumpability:audit-complete",
      (event: AnyEvent) => {
        void this.eventBus.emit(event);
      },
    );

    this.lumpabilityAuditor.on(
      "lumpability:weak-compression",
      (event: AnyEvent) => {
        void this.eventBus.emit(event);
      },
    );

    // VK axiom loss — critical event. The AxiomLossError thrown by the auditor
    // makes compaction discard the summary; this event is diagnostic data.
    this.lumpabilityAuditor.on("lumpability:axiom-loss", (event: AnyEvent) => {
      void this.eventBus.emit(event);
      console.warn(
        `[ORCH] AXIOM LOSS detected in compaction: ${JSON.stringify(event)}`,
      );
    });
  }

  /**
   * #wireEvolutionEvents — connect EventBus events to PriceEvolver feedback handlers.
   *
   * The PriceEvolver listens to regime changes, cohomology updates, SOC metrics,
   * and lumpability audits to compute edge fitness and apply Pólya reinforcement.
   */
  #wireEvolutionEvents(): void {
    this.eventBus.subscribe("regime:classification", (event: AnyEvent) => {
      const e = event as unknown as { regime: string };
      this.priceEvolver.onRegimeChange(e.regime);
    });

    this.eventBus.subscribe(
      "sheaf:h1-obstruction-detected",
      (event: AnyEvent) => {
        const e = event as unknown as { h1Dimension: number };
        this.priceEvolver.onCohomologyUpdate(e.h1Dimension);
      },
    );

    this.eventBus.subscribe("sheaf:consensus-reached", (event: AnyEvent) => {
      this.priceEvolver.onCohomologyUpdate(0);
      // H⁰ is the sheaf signal that actually moves; H¹ is ≈0 by construction.
      const e = event as unknown as { h0Dimension?: number };
      if (typeof e.h0Dimension === "number") {
        this.priceEvolver.onFragmentationUpdate(e.h0Dimension);
      }
    });

    /*
     * Gap closure — the strongest fitness signal (+1.0) and, until now, dead
     * code: `onGapClosure` had ZERO call sites anywhere in the repo. The
     * ObstructionHandler fills gaps and announces it, but nothing forwarded
     * that to the evolver, so the reward was unreachable.
     */
    this.eventBus.subscribe("orch:obstruction-filled", (event: AnyEvent) => {
      const e = event as unknown as {
        bridgeNodes?: readonly string[];
        newNodes?: readonly string[];
      };
      const nodes = e.bridgeNodes ?? e.newNodes ?? [];
      if (nodes.length > 0) this.priceEvolver.onGapClosure(nodes);
    });

    this.eventBus.subscribe("soc:metrics", (event: AnyEvent) => {
      const e = event as unknown as { cdp: number };
      this.priceEvolver.onSOCMetrics(e.cdp);
    });

    this.eventBus.subscribe(
      "lumpability:weak-compression",
      (event: AnyEvent) => {
        const e = event as unknown as { sourceEntryIds: readonly string[] };
        this.priceEvolver.onWeakLumpability(e.sourceEntryIds);
      },
    );
  }

  /**
   * Register default subscribers for monitoring and observability.
   */
  #registerDefaultSubscribers(): void {
    this.eventBus.subscribe("sheaf:consensus-reached", (event) => {
      const e = event as { h0Dimension?: number };
      console.log(
        `[ORCH] Iteration ${this.#iterationCounter}: Sheaf consensus at h0=${e.h0Dimension ?? "?"}`,
      );
    });

    this.eventBus.subscribe("sheaf:h1-obstruction-detected", (event) => {
      const e = event as { h1Dimension?: number };
      console.log(
        `[ORCH] Iteration ${this.#iterationCounter}: H^1 obstruction dim=${e.h1Dimension ?? "?"}`,
      );
    });

    this.eventBus.subscribe("soc:metrics", (event) => {
      const e = event as {
        iteration?: number;
        cdp?: number;
        vonNeumannEntropy?: number;
        embeddingEntropy?: number;
        surprisingEdgeRatio?: number;
      };
      console.log(
        `[ORCH] Iteration ${e.iteration ?? "?"}: SOC metrics ` +
          `CDP=${(e.cdp ?? 0).toFixed(3)}, ` +
          `VNE=${(e.vonNeumannEntropy ?? 0).toFixed(3)}, ` +
          `EE=${(e.embeddingEntropy ?? 0).toFixed(3)}, ` +
          `SER=${(e.surprisingEdgeRatio ?? 0).toFixed(2)}`,
      );
    });

    this.eventBus.subscribe("phase:transition", (event) => {
      const e = event as {
        iteration?: number;
        correlationCoefficient?: number;
      };
      console.log(
        `[ORCH] Iteration ${e.iteration ?? "?"}: PHASE TRANSITION detected ` +
          `(r=${(e.correlationCoefficient ?? 0).toFixed(3)})`,
      );
    });

    this.eventBus.subscribe("lumpability:weak-compression", (event) => {
      const e = event as {
        summaryNodeId?: string;
        escalationLevel?: number;
        entropyPreservationRatio?: number;
      };
      console.log(
        `[ORCH] WEAK LUMPABILITY at ${e.summaryNodeId ?? "?"} ` +
          `(L${e.escalationLevel ?? "?"}, ratio=${(e.entropyPreservationRatio ?? 0).toFixed(3)})`,
      );
    });

    this.eventBus.subscribe("soc:system1-early-convergence", (event) => {
      const e = event as {
        iteration?: number;
        eeVariance?: number;
        vneSlope?: number;
      };
      console.log(
        `[ORCH] SYSTEM 1 OVERRIDE detected at iteration ${e.iteration ?? "?"}: ` +
          `EE variance=${(e.eeVariance ?? 0).toFixed(4)}, ` +
          `VNE slope=${(e.vneSlope ?? 0).toFixed(4)}`,
      );
    });
  }

  // -------------------------------------------------------------------------
  // Public: runReasoning()
  // -------------------------------------------------------------------------

  /**
   * runReasoning — execute the full AGEM reasoning pipeline for one iteration.
   *
   * Pipeline:
   *   1. Increment iteration counter
   *   2. Preprocess text via TNA
   *   3. Build co-occurrence graph
   *   4. Run Louvain community detection
   *   5. Append prompt to LCM
   *   6. Run Sheaf cohomology analysis (emits consensus or obstruction events)
   *   7. Compute SOC metrics (emits soc:metrics and optionally phase:transition)
   *
   * Events emitted:
   *   - 'sheaf:consensus-reached' or 'sheaf:h1-obstruction-detected'
   *   - 'soc:metrics'
   *   - Optionally: 'phase:transition', 'orch:state-changed', 'orch:obstruction-filled'
   *
   * @param prompt - Text input for this reasoning iteration.
   */
  async runReasoning(
    prompt: string,
    signal?: AbortSignal,
    options: ReasoningCycleOptions = {},
  ): Promise<void> {
    if (signal?.aborted) throw new Error("Aborted");
    // Step 1: Increment iteration counter
    this.#iterationCounter++;
    // Tell the evolver which iteration the events about to fire belong to,
    // BEFORE any of them fire. See PriceEvolver#beginIteration.
    this.priceEvolver.beginIteration(this.#iterationCounter);

    /*
     * Per-phase wall-clock, because "the cycle took 14 minutes" is not an
     * actionable fact. The in-process phases (TNA, Louvain, sheaf, SOC) are
     * milliseconds; the cost is in the phases that leave the process — LCM
     * compaction and per-node embedding, both of which are network round trips
     * to a model provider. Those were invisible until this existed.
     */
    const phaseMs: Record<string, number> = {};
    const cycleStart = Date.now();
    let phaseMark = cycleStart;
    const lap = (label: string): void => {
      const now = Date.now();
      phaseMs[label] = (phaseMs[label] ?? 0) + (now - phaseMark);
      phaseMark = now;
    };

    // Step 2: Preprocess text via TNA
    const preprocessed = this.tnaPreprocessor.preprocess(prompt);
    lap("preprocess");

    // Step 3: Build co-occurrence graph from preprocessed tokens
    // ingest() handles both lemmatization and sliding window internally
    this.tnaGraph.ingest(prompt, this.#iterationCounter);
    lap("graph_ingest");

    console.log(
      `[ORCH] Iteration ${this.#iterationCounter}: TNA processed ` +
        `${preprocessed.tokens.length} tokens → graph has ${this.tnaGraph.order} nodes`,
    );

    // Step 4: Run Louvain community detection (only when graph has nodes)
    if (this.tnaGraph.order > 0) {
      const communities = this.tnaLouvain.detect(42 /* deterministic seed */);
      const modularity = this.tnaLouvain.getModularity();
      console.log(
        `[ORCH] Iteration ${this.#iterationCounter}: Communities detected: ` +
          `${communities.communityCount}, modularity=${modularity.toFixed(3)}`,
      );

      // Phase 6: Centrality time-series update (TNA-09)
      // computeIfDue() checks internal interval and computes centrality + updates time series
      this.tnaCentrality.computeIfDue(this.#iterationCounter);

      // Phase 6: Layout computation (TNA-08)
      // computeIfDue() checks internal interval and runs ForceAtlas2 if needed
      if (this.tnaGraph.order >= 3) {
        this.tnaLayout.computeIfDue(this.#iterationCounter);
      }
    }
    lap("louvain_centrality_layout");

    // Step 5: Append prompt to LCM
    const lcmEntries =
      options.lcmEntries
        ?.map((entry) => entry.trim())
        .filter((entry) => entry.length > 0) ?? [];
    const entryIds =
      lcmEntries.length > 0
        ? await this.lcmClient.appendBatch(lcmEntries, signal)
        : [await this.lcmClient.append(prompt, signal)];
    lap("lcm_append");
    if (signal?.aborted) throw new Error("Aborted");
    console.log(
      `[ORCH] Iteration ${this.#iterationCounter}: Appended ${entryIds.length} LCM entr${entryIds.length === 1 ? "y" : "ies"}: ${entryIds.join(", ")}`,
    );
    // The registry changed, so any previously built sheaf is now stale until
    // this cycle rebuilds it (or a sectioned run performs its final rebuild).
    (this as any).sheafBuiltFromRegistry = false;
    (this as any).sheafAnalyzedFromRegistry = false;
    (this as any).sheafBuildError = null;

    // Context compaction / escalation check
    const store = this.lcmClient.store;
    const allEntries = store.getAll();

    // PERF: avoid re-tokenizing the entire history every cycle.
    // Each LCMEntry already carries its own tokenCount (computed once at append),
    // so the sum is free. Concatenation adds "\n\n" separators between entries,
    // which the per-entry counts do not include; we add a generous separator
    // allowance (8 tokens per gap) so the cheap estimate is an UPPER bound and
    // never causes us to skip a genuinely-needed escalation. Only when this
    // upper bound could cross the level-1 limit do we pay to build the big
    // string and tokenize it inside escalate(). Below the limit, escalate()
    // would return level 0 anyway, so behaviour is identical.
    const SEPARATOR_TOKEN_ALLOWANCE = 8;
    const estimatedTokens =
      allEntries.reduce((sum, e) => sum + e.tokenCount, 0) +
      Math.max(0, allEntries.length - 1) * SEPARATOR_TOKEN_ALLOWANCE;

    let result: EscalationResult = {
      level: 0,
      output: "",
      inputTokens: estimatedTokens,
      outputTokens: estimatedTokens,
      compressorUsed: false,
    };

    /*
     * Compaction decision. Three defects in the old `estimatedTokens > limit`
     * trigger, all of which this replaces:
     *
     * 1. CONTENT-BLIND. A token count is not a memory bottleneck. The theory
     *    this mechanism implements says pressure forces hierarchy over settled
     *    structure; consolidating material that is still actively developing
     *    destroys articulation that is still needed — which is exactly what
     *    the LumpabilityAuditor calls weak compression. Every run to date sat
     *    in `nascent` while compaction fired on every cycle.
     *
     * 2. MONOTONE. The LCM store is append-only, so `estimatedTokens` never
     *    decreases. Once the threshold was crossed it stayed crossed forever,
     *    and the trigger fired every subsequent cycle for the life of the
     *    session.
     *
     * 3. QUADRATIC. Each of those firings re-compacted the ENTIRE accumulated
     *    history, so cost grew with session length — the measured 49s of a
     *    53s cycle, still climbing.
     *
     * Now: consolidate material that has SETTLED (previous cycle's regime is
     * stable — this runs before SOC, so the regime available is last cycle's,
     * which is the right question anyway: "has what I have accumulated
     * settled?"), or when a genuine ceiling forces it. Only ever over entries
     * not already folded into a summary, which keeps each compaction bounded
     * and builds an actual hierarchy in the DAG instead of repeatedly
     * flattening the whole history.
     */
    // Read from the DAG rather than tracked separately, so it survives a session
    // restore. A private set did not: every reload paid to re-summarize the
    // whole history and added a duplicate summary.
    const consolidatedEntryIds = new Set(
      this.lcmDag.snapshot().flatMap((node) => node.originalEntryIds),
    );
    const unconsolidated = allEntries.filter(
      (e) => !consolidatedEntryIds.has(e.id),
    );
    const newTokens = unconsolidated.reduce((sum, e) => sum + e.tokenCount, 0);

    const settled =
      this.#currentRegime === "stable" || this.#currentRegime === "transitioning";
    const atCeiling = estimatedTokens >= this.#lcmCompactionCeilingTokens;
    const worthConsolidating =
      newTokens >= this.#lcmCompactionMinNewTokens + this.#rejectedTokens();

    const shouldCompact = worthConsolidating && (settled || atCeiling);

    if (shouldCompact && unconsolidated.length > 0) {
      const concatenatedText = unconsolidated.map((e) => e.content).join("\n\n");
      const target = Math.max(
        64,
        Math.floor(newTokens * this.#lcmCompactionTargetRatio),
      );
      console.log(
        `[ORCH] Iteration ${this.#iterationCounter}: consolidating ${unconsolidated.length} entries ` +
          `(${newTokens} new tokens → target ${target}) — reason: ${
            atCeiling ? "ceiling" : `regime settled (${this.#currentRegime})`
          }`,
      );
      result = await this.lcmEscalation.escalate(concatenatedText, target);
    }
    if (result.level > 0) {
      const originalEntryIds = unconsolidated.map((e) => e.id);
      // Level 3 only cuts the source, so it cannot say anything the source does
      // not, and there is no summarizer to repair it with.
      const verification =
        result.level < 3
          ? await verifySummary(
              result.output,
              unconsolidated.map((e) => e.content),
              this.#embedder,
              this.#compressor ?? undefined,
              { claimCheck: this.#lcmClaimCheck, ...(signal ? { signal } : {}) },
            )
          : null;
      const content = verification?.content ?? result.output;
      const summaryNode: SummaryNode = {
        id: `summary-${uuidv7()}`,
        content,
        originalEntryIds,
        createdAt: Date.now(),
        version: 1,
        metrics: {
          level: result.level,
          inputTokens: result.inputTokens,
          outputTokens:
            content === result.output
              ? result.outputTokens
              : new GptTokenCounter().countTokens(content),
          compressorUsed: result.compressorUsed,
          ...(verification
            ? {
                grounding: verification.grounding,
                coverage: verification.coverage,
                revised: verification.revised,
                removedClaims: verification.removed,
                claimCheck: verification.claimCheck,
              }
            : {}),
        },
        metricHistory: [],
        intermediateCompressions: [],
      };

      // Check before committing, against exactly what was summarized. A summary
      // that misstates its source or lost an axiom is dropped and the cycle goes
      // on: the sources are still in the store, so failing the whole run would
      // gain nothing.
      let rejection = verification?.reason;
      if (rejection === undefined) {
        try {
          await this.auditCompaction(
            summaryNode,
            unconsolidated,
            result.level as EscalationLevel,
            signal,
          );
        } catch (err) {
          if (!(err instanceof AxiomLossError)) throw err;
          rejection = err.message;
        }
      }
      const accepted = rejection === undefined;
      if (!accepted) {
        this.#rejectedCompaction = { store, tokens: newTokens };
        console.warn(`[ORCH] Discarded compaction: ${rejection}`);
      }

      // Generate reflections at compaction (Move C1)
      let reflections: Array<{ question: string; answer: string }> = [];
      if (
        accepted &&
        this.#compressor &&
        typeof this.#compressor.generateReflections === "function"
      ) {
        try {
          reflections = await this.#compressor.generateReflections(content);
        } catch (err) {
          console.error("[ORCH] Reflection generation failed:", err);
        }
      }

      summaryNode.metrics.reflections = reflections;

      // Seed reflection question embeddings in the active subgraph cache
      const active = this.subgraphRegistry.activeSubgraph;
      for (let i = 0; i < reflections.length; i++) {
        const ref = reflections[i];
        if (ref && ref.question) {
          try {
            const vec = await this.#embedder.embed(ref.question, signal);
            active.cache.seed(`${summaryNode.id}-ref-${i}`, vec);
          } catch (err) {
            console.error(
              `[ORCH] Failed to embed reflection question ${i}:`,
              err,
            );
          }
        }
      }

      if (accepted) {
        this.#rejectedCompaction = null;
        this.lcmDag.addSummaryNode(summaryNode);
        console.log(
          `[ORCH] Iteration ${this.#iterationCounter}: LCM context escalation triggered level ${result.level} compaction: ${summaryNode.id}`,
        );
      }
    }

    lap("lcm_compaction");

    // Step 6: Run Sheaf cohomology analysis
    // Dynamically construct CellularSheaf base graph from SubgraphRegistry (Move B2)
    if (options.buildSheaf !== false) {
      await this.#rebuildRegistrySheaf();

      const sheafVertices = this.sheaf.getVertexIds().length;
      const sheafEdges = this.sheaf.getEdgeIds().length;
      if (options.analyzeSheaf !== false) {
        const cohomologyResult = this.analyzeRegistrySheaf();
        if (cohomologyResult) {
          console.log(
            `[ORCH] Iteration ${this.#iterationCounter}: Sheaf analysis: ` +
              `h0=${cohomologyResult.h0Dimension}, h1=${cohomologyResult.h1Dimension}`,
          );
          // Registry topology is reported numerically only. It deliberately
          // emits no consensus/obstruction event because its maps are derived
          // from embedding similarity rather than content agreement.
        } else {
          console.log(
            `[ORCH] Iteration ${this.#iterationCounter}: Sheaf analysis not computed ` +
              `(${sheafVertices} registry vertices, ${sheafEdges} edges)`,
          );
        }
      } else {
        console.log(
          `[ORCH] Iteration ${this.#iterationCounter}: Sheaf analysis deferred ` +
            `(${sheafVertices} registry vertices, ${sheafEdges} edges)`,
        );
      }
    } else {
      console.log(
        `[ORCH] Iteration ${this.#iterationCounter}: Registry sheaf build deferred ` +
          `(${this.subgraphRegistry.list().length} registry vertices)`,
      );
    }

    lap("sheaf");

    // Step 7: Compute SOC metrics
    // Build SOCInputs from TNA graph outputs.
    // edges: graph edges as numeric index pairs (required by vonNeumannEntropy)
    const graphInstance = this.tnaGraph.getGraph();
    const nodeList = graphInstance.nodes();
    const nodeIndexMap = new Map<string, number>();
    nodeList.forEach((nodeId, idx) => nodeIndexMap.set(nodeId, idx));

    const edges: Array<{ source: number; target: number; weight: number }> = [];
    graphInstance.forEachEdge((_edge, attrs, source, target) => {
      const srcIdx = nodeIndexMap.get(source);
      const tgtIdx = nodeIndexMap.get(target);
      if (srcIdx !== undefined && tgtIdx !== undefined) {
        edges.push({
          source: srcIdx,
          target: tgtIdx,
          weight: (attrs as { weight?: number }).weight ?? 1,
        });
      }
    });

    lap("soc_inputs");

    // Build node embeddings for SOC (cache new nodes only)
    await this.#updateNodeEmbeddings(graphInstance, signal);
    lap("embeddings");
    if (signal?.aborted) throw new Error("Aborted");

    const socInputs: SOCInputs = {
      nodeCount: this.tnaGraph.order,
      edges,
      embeddings: this.#nodeEmbeddings,
      communityAssignments: this.#buildCommunityMap(),
      newEdges: this.#getNewEdges(graphInstance, this.#iterationCounter),
      iteration: this.#iterationCounter,
    };

    // Store previous inputs for Phase 6 tracking
    this.#previousSocInputs = socInputs;

    this.socTracker.computeAndEmit(socInputs);
    lap("soc_metrics");
    // Events 'soc:metrics' and optionally 'phase:transition' fire here

    // Step 8: Evolve reasoning paths via Price equation
    const decomp = this.priceEvolver.evolve(this.#iterationCounter);
    console.log(
      `[ORCH] Iteration ${this.#iterationCounter}: Price equation — ` +
        `selection=${decomp.selection.toFixed(4)}, ` +
        `transmission=${decomp.transmission.toFixed(4)}, ` +
        `explore/exploit=${this.priceEvolver.getExploreExploitRatio().toFixed(2)}`,
    );
    void this.eventBus.emit({
      type: "evolution:price-decomposition",
      iteration: this.#iterationCounter,
      timestamp: Date.now(),
      selection: decomp.selection,
      transmission: decomp.transmission,
      totalChange: decomp.totalChange,
      meanFitness: decomp.meanFitness,
      populationSize: decomp.populationSize,
      regime: decomp.regime,
      learningRate: this.priceEvolver.getCurrentLearningRate(),
      exploreExploitRatio: this.priceEvolver.getExploreExploitRatio(),
    } as AnyEvent);
    lap("evolution");

    // Report where the cycle actually went, slowest phase first.
    const totalMs = Date.now() - cycleStart;
    this.#lastPhaseTimings = { ...phaseMs, total: totalMs };
    const ranked = Object.entries(phaseMs)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${(v / 1000).toFixed(1)}s`)
      .join(" ");
    console.log(
      `[ORCH] Iteration ${this.#iterationCounter}: cycle took ${(totalMs / 1000).toFixed(1)}s — ${ranked}`,
    );
  }

  /** Per-phase wall-clock of the most recent cycle, in ms. */
  #lastPhaseTimings: Record<string, number> = {};

  /**
   * Regime as of the last classification. Compaction reads this to decide
   * whether the accumulated material has settled enough to consolidate.
   */
  #currentRegime = "nascent";

  /**
   * The last compaction discarded by verification or for axiom loss. Its material stays
   * unconsolidated, so without this every later cycle would pay to retry it.
   */
  #rejectedCompaction: { store: ImmutableStore; tokens: number } | null = null;

  /** Tokens already tried and rejected in the active subgraph. */
  #rejectedTokens(): number {
    return this.#rejectedCompaction?.store === this.lcmClient.store
      ? this.#rejectedCompaction.tokens
      : 0;
  }

  /** Force consolidation at this total size regardless of regime. */
  #lcmCompactionCeilingTokens = 32000;
  /** Below this much NEW material, there is nothing worth consolidating. */
  #lcmCompactionMinNewTokens = 4000;
  /** Compress settled material to this fraction of its size. */
  #lcmCompactionTargetRatio = 0.4;
  /** Costs extra model calls per compaction; see verifySummary. */
  #lcmClaimCheck = true;

  /** Deployment overrides for LCM escalation thresholds. */
  readonly #lcmThresholdOverrides?: Partial<{
    level1TokenLimit: number;
    level2MinRatio: number;
    level3KTokens: number;
    coherenceSimilarityThreshold: number;
  }>;

  /** Where the last cycle spent its time. Empty before the first cycle. */
  getLastPhaseTimings(): Readonly<Record<string, number>> {
    return this.#lastPhaseTimings;
  }

  // -------------------------------------------------------------------------
  // Public: shutdown()
  // -------------------------------------------------------------------------

  /**
   * shutdown — graceful teardown of the Orchestrator.
   *
   * For Phase 5: placeholder for future resource cleanup (Phase 6+).
   * Future enhancements: drain EventBus, terminate AgentPool, flush LCM.
   */
  async shutdown(): Promise<void> {
    await this.obstructionHandler.shutdown();
    console.log("[ORCH] Shutdown complete.");
  }

  // -------------------------------------------------------------------------
  // Public: inspection helpers
  // -------------------------------------------------------------------------

  /**
   * getIterationCount — returns the number of runReasoning() calls made.
   */
  getIterationCount(): number {
    return this.#iterationCounter;
  }

  /**
   * setIterationCount — restore the iteration counter from a saved state.
   * Used by the persistence layer when loading a previously saved session.
   */
  setIterationCount(count: number): void {
    this.#iterationCounter = count;
  }

  /**
   * getNodeEmbeddings — returns the cached node embedding map.
   * Used by the persistence layer for state serialization.
   */
  getNodeEmbeddings(): ReadonlyMap<string, Float64Array> {
    return this.#nodeEmbeddings;
  }

  /**
   * setNodeEmbeddings — restore node embeddings from a saved state.
   * Used by the persistence layer when loading a previously saved session.
   */
  setNodeEmbeddings(embeddings: Map<string, Float64Array>): void {
    this.#nodeEmbeddings = embeddings;
  }

  /**
   * getState — returns the current operational state (NORMAL/OBSTRUCTED/CRITICAL).
   */
  getState(): OrchestratorState {
    return this.stateManager.getState();
  }

  /**
   * snapshot — returns a serializable snapshot of the entire orchestrator state.
   */
  snapshot(): {
    iterationCounter: number;
    stateManager: any;
    socTracker: any;
  } {
    return {
      iterationCounter: this.#iterationCounter,
      stateManager: this.stateManager.snapshot(),
      socTracker: this.socTracker.snapshot(),
    };
  }

  /**
   * restore — restores the entire orchestrator state from a saved snapshot.
   */
  restore(snap: {
    iterationCounter: number;
    stateManager: any;
    socTracker: any;
  }): void {
    this.#iterationCounter = snap.iterationCounter;
    this.stateManager.restore(snap.stateManager);
    this.socTracker.restore(snap.socTracker);
  }

  /**
   * auditCompaction — trigger a lumpability audit on a compaction result.
   *
   * Called when ContextDAG creates a SummaryNode via EscalationProtocol.
   * Compares embedding entropy of the source entries against the summary
   * to detect information loss (weak lumpability).
   *
   * Events emitted via EventBus:
   *   - 'lumpability:audit-complete' (every audit)
   *   - 'lumpability:weak-compression' (only when classification = 'weak')
   *   - 'lumpability:axiom-loss' (when VK axioms are lost — AxiomLossError thrown)
   *
   * AxiomLossError propagates. The caller must not commit that summary.
   *
   * @param summaryNode    - The SummaryNode produced by compaction.
   * @param sourceEntries  - The original LCMEntries that were compacted.
   * @param escalationLevel - Which level produced this summary (1, 2, or 3).
   * @throws AxiomLossError if VK constraints were lost during compression.
   */
  async auditCompaction(
    summaryNode: SummaryNode,
    sourceEntries: readonly LCMEntry[],
    escalationLevel: EscalationLevel,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw new Error("Aborted");
    await this.lumpabilityAuditor.audit(
      summaryNode,
      sourceEntries,
      escalationLevel,
    );
    // AxiomLossError propagates naturally — caller must handle recovery.
  }

  // -------------------------------------------------------------------------
  #initLcm(
    embedder: IEmbedder,
    compressor?: ICompressor,
    embeddingModel = "",
  ): void {
    const tokenCounter = new GptTokenCounter();
    const registry = new SubgraphRegistry(
      embedder,
      tokenCounter,
      embeddingModel,
    );
    (this as any).subgraphRegistry = registry;

    const active = registry.activeSubgraph;
    (this as any).lcmClient = new LCMClient(
      active.store,
      active.cache,
      embedder,
    );
    (this as any).lcmDag = active.dag;

    /*
     * LCM escalation thresholds.
     *
     * `level1TokenLimit` is the token count above which the accumulated LCM is
     * compacted by an LLM summarization call. It is the single most expensive
     * knob in a cycle: measured at 49.2s of a 53.1s cycle — 93% — because the
     * old hardcoded value of 1000 tokens is smaller than a single paragraph of
     * real corpus, so compaction fired on EVERY cycle.
     *
     * The default is now sized for modern context windows: compaction should
     * be an occasional consolidation, not a per-cycle tax. Override per
     * deployment via the constructor options (the backend maps env vars onto
     * these) — small models with short contexts want a lower number, and a
     * lower number is also what the original 1000 was implicitly assuming.
     */
    const thresholds = {
      level1TokenLimit: this.#lcmThresholdOverrides?.level1TokenLimit ?? 32000,
      level2MinRatio: this.#lcmThresholdOverrides?.level2MinRatio ?? 0.8,
      level3KTokens: this.#lcmThresholdOverrides?.level3KTokens ?? 2000,
      coherenceSimilarityThreshold:
        this.#lcmThresholdOverrides?.coherenceSimilarityThreshold ?? 0.7,
    };
    const comp = compressor ?? new MockCompressor();
    this.#compressor = comp;
    (this as any).lcmEscalation = new EscalationProtocol(
      comp,
      tokenCounter,
      thresholds,
    );
  }

  /** Activate a subgraph and wire its client and DAG. */
  activateSubgraph(id: string): void {
    this.subgraphRegistry.activate(id);
    const active = this.subgraphRegistry.activeSubgraph;
    (this as any).lcmClient = new LCMClient(
      active.store,
      active.cache,
      this.#embedder,
    );
    (this as any).lcmDag = active.dag;
  }

  /** Resolve a named subgraph, activate it, and rewire all active LCM handles. */
  activateOrCreateSubgraph(name: string): Subgraph {
    const subgraph = this.subgraphRegistry.getOrCreate(name);
    this.activateSubgraph(subgraph.id);
    return subgraph;
  }

  /** Analyze the current registry sheaf only when it has comparison topology. */
  analyzeRegistrySheaf(): CohomologyResult | null {
    if (
      !this.sheafBuiltFromRegistry ||
      this.sheaf.getVertexIds().length < 2 ||
      this.sheaf.getEdgeIds().length === 0
    ) {
      return null;
    }
    /*
     * Registry restriction maps are derived from embedding similarity. Their
     * H1 is cycle topology, not a content obstruction, so do not route it
     * through CohomologyAnalyzer's obstruction/consensus event semantics or
     * the operational-state/spawner machinery wired to those events.
     */
    const result = computeCohomology(this.sheaf);
    (this as any).sheafAnalyzedFromRegistry = true;
    return result;
  }

  /** Build the current registry sheaf once, then analyze its comparison topology. */
  async rebuildAndAnalyzeRegistrySheaf(): Promise<CohomologyResult | null> {
    await this.#rebuildRegistrySheaf();
    return this.analyzeRegistrySheaf();
  }

  /** Replace the derived sheaf atomically from the registry, recording failures. */
  async #rebuildRegistrySheaf(): Promise<void> {
    (this as any).sheafBuiltFromRegistry = false;
    (this as any).sheafAnalyzedFromRegistry = false;
    (this as any).sheafBuildError = null;
    try {
      const dynamicSheaf = await this.buildSheafFromRegistry();
      (this as any).sheaf = dynamicSheaf;
      (this as any).sheafBuiltFromRegistry = true;
    } catch (error) {
      (this as any).sheafBuildError =
        error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  #initSheaf(): void {
    (this as any).sheaf = buildFlatSheaf(2, 1);
    (this as any).cohomologyAnalyzer = new CohomologyAnalyzer();
  }

  #initTna(): void {
    (this as any).tnaPreprocessor = new Preprocessor({ minTfidfWeight: 0.0 });
    (this as any).tnaGraph = new CooccurrenceGraph(this.tnaPreprocessor);
    (this as any).tnaLouvain = new LouvainDetector(this.tnaGraph);
    (this as any).tnaCentrality = new CentralityAnalyzer(this.tnaGraph);
    (this as any).tnaGapDetector = new GapDetector(
      this.tnaGraph,
      this.tnaLouvain,
      this.tnaCentrality,
    );
    (this as any).tnaCatalystGenerator = new CatalystQuestionGenerator(
      this.tnaGraph,
      this.tnaCentrality,
    );
    (this as any).tnaLayout = new LayoutComputer(this.tnaGraph);
    (this as any).tnaSummarizer = new CommunitySummarizer(
      this.tnaGraph,
      this.tnaLouvain,
      this.tnaCentrality,
    );
  }

  #initSoc(): void {
    (this as any).socTracker = new SOCTracker({ correlationWindowSize: 10 });
  }

  #initLumpability(embedder: IEmbedder): void {
    const tokenCounter = new GptTokenCounter();
    (this as any).lumpabilityAuditor = new LumpabilityAuditor(
      embedder,
      tokenCounter,
    );

    // Wire VK axiom preservation checker (Phase 1: embedding-based)
    const vkChecker = new EmbeddingVKChecker(embedder);
    this.lumpabilityAuditor.setVKChecker(vkChecker);
  }

  #initEvolution(): void {
    (this as any).priceEvolver = new PriceEvolver(this.tnaGraph.getGraph());
  }

  #initOrchestration(): void {
    const vdwConfig =
      this.#vdwAgentMaxIterations !== undefined
        ? { agentMaxIterations: this.#vdwAgentMaxIterations }
        : {};
    const vdwSpawner = new VdWAgentSpawner(this.eventBus, vdwConfig);
    (this as any).obstructionHandler = new ObstructionHandler(
      this.eventBus,
      this.tnaGapDetector,
      this.tnaGraph,
      { agentPoolSize: 4, vdwSpawner },
    );
  }

  // -------------------------------------------------------------------------
  // Private: SOCInputs helpers
  // -------------------------------------------------------------------------

  /** Embed any TNA graph nodes not yet in the cache. */
  async #updateNodeEmbeddings(
    graph: ReturnType<CooccurrenceGraph["getGraph"]>,
    signal?: AbortSignal,
  ): Promise<void> {
    const nodesToEmbed: string[] = [];
    graph.forEachNode((nodeId) => {
      if (!this.#nodeEmbeddings.has(nodeId)) {
        nodesToEmbed.push(nodeId);
      }
    });

    if (nodesToEmbed.length === 0) return;

    if (this.#embedder.embedBatch) {
      signal?.throwIfAborted();
      const vectors = await this.#embedder.embedBatch(nodesToEmbed, signal);
      signal?.throwIfAborted();
      if (vectors.length !== nodesToEmbed.length) {
        throw new Error(
          `Embedding batch returned ${vectors.length} vectors for ` +
            `${nodesToEmbed.length} TNA nodes.`,
        );
      }
      nodesToEmbed.forEach((nodeId, index) => {
        const vector = vectors[index];
        if (!vector || vector.length === 0) {
          throw new Error(`Embedding batch returned an empty vector for '${nodeId}'.`);
        }
        this.#nodeEmbeddings.set(nodeId, vector);
      });
      console.log(
        `[ORCH] Embedded ${this.#nodeEmbeddings.size} TNA nodes ` +
          `(${nodesToEmbed.length} new, batched)`,
      );
      return;
    }

    // Parallelize embedding calls (batches of 10 to avoid overwhelming the API)
    const batchSize = 10;
    for (let i = 0; i < nodesToEmbed.length; i += batchSize) {
      const batch = nodesToEmbed.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(async (nodeId) => {
          if (signal?.aborted) throw new Error("Aborted");
          const embedding = await this.#embedder.embed(nodeId, signal);
          return { nodeId, embedding };
        }),
      );
      for (const result of results) {
        this.#nodeEmbeddings.set(result.nodeId, result.embedding);
      }
    }

    if (nodesToEmbed.length > 0) {
      console.log(
        `[ORCH] Embedded ${this.#nodeEmbeddings.size} TNA nodes (${nodesToEmbed.length} new)`,
      );
    }
  }

  /** Build community assignment map from the Louvain detector. */
  #buildCommunityMap(): Map<string, number> {
    const map = new Map<string, number>();
    const graph = this.tnaGraph.getGraph();
    graph.forEachNode((nodeId, attrs) => {
      const communityId = (attrs as { communityId?: number }).communityId;
      if (communityId !== undefined) {
        map.set(nodeId, communityId);
      }
    });
    return map;
  }

  /** Get edges created at a specific iteration. */
  #getNewEdges(
    graph: ReturnType<CooccurrenceGraph["getGraph"]>,
    iteration: number,
  ): Array<SOCInputs["newEdges"][number]> {
    const result: Array<SOCInputs["newEdges"][number]> = [];
    graph.forEachEdge((_edge, attrs, source, target) => {
      if (
        (attrs as { createdAtIteration?: number }).createdAtIteration ===
        iteration
      ) {
        const rawOrigin = (attrs as { origin?: string }).origin;
        const origin = [
          "corpus-cooccurrence",
          "phrase",
          "catalyst-proposal",
          "vdw-proposal",
          "accepted-discovery",
        ].includes(rawOrigin ?? "")
          ? (rawOrigin as SOCInputs["newEdges"][number]["origin"])
          : "unknown";
        result.push({ source, target, createdAtIteration: iteration, origin });
      }
    });
    return result;
  }

  /**
   * buildSheafFromRegistry — assemble a CellularSheaf over the subgraph registry.
   *
   * What this builds:
   *   - Vertices = subgraphs. Each carries a scalar (dim=1) stalk: a single
   *     real-valued "section" representing the subgraph's level of activation.
   *   - Edges = pairs of subgraphs whose concept centroids exceed `threshold`.
   *     The edge stalk is also scalar.
   *   - sourceRestriction: F_{u <- e} = [1.0]  (identity).
   *     targetRestriction: F_{v <- e} = [sim]  (cosine similarity of the two
   *       concept centroids, in [-1, 1]).
   *
   * What this means mathematically:
   *   Consensus (B*x = 0) reads as  x_v * sim_uv = x_u  on each edge. A global
   *   section is any vertex assignment whose neighboring values agree weighted
   *   by their semantic similarity.
   *
   *   H^0 IS A DIMENSION, NOT A COUNT. It is dim ker(B) = the dimension of the
   *   global section space. The claim this comment used to make — "H^0 =
   *   #components-of-the-similarity-graph" — holds only when every stalk is
   *   1-dimensional. Here vertex stalks are `getConceptSubspace(id, 3)`, so a
   *   stalk carries up to 3 dimensions and with no edges
   *       H^0 = c0Dimension = SUM of vertex stalk dims
   *   (see CohomologyAnalyzer's N1 === 0 branch). One subgraph with a 3-D
   *   concept subspace therefore reports H^0 = 3 — which reads exactly like
   *   "three semantic clusters" and is nothing of the kind.
   *
   *   MEASURED: H^0 sat at 3 across iterations 12, 13 and 14 while the concept
   *   graph grew by hundreds of nodes. That constancy was the k=3 cap on
   *   getConceptSubspace, not a stable finding about the corpus. Successive
   *   analyses read it as a component count throughout.
   *   H^1 emerges when, around a cycle of subgraphs, the product of similarity
   *   weights around the loop does NOT equal 1 — i.e. the system cannot
   *   self-consistently weigh the same content via two different paths. That
   *   is a real semantic obstruction, not graph topology.
   *
   * What this is NOT (yet):
   *   The full vector-valued sheaf, where stalks carry the EMBED_DIM-dim
   *   concept vectors themselves and restriction maps are linear projections
   *   between concept bases. That lift is correct semantically but requires
   *   per-pair basis fitting (Procrustes / orthogonal regression) and is
   *   deferred. See TODO below.
   *
   *   Note on the "Kronecker shortcut": IF every restriction map were
   *     sim_uv * I_{EMBED_DIM}
   *   then the full coboundary would factor as B_scalar (x) I_{EMBED_DIM},
   *   and  dim(H^k_full) = EMBED_DIM * dim(H^k_scalar). In that special case
   *   the scalar computation here would be the correct optimized form. But
   *   that case is a strong assumption (it says every restriction is a
   *   uniform rescale of every embedding component, which loses any rotation
   *   between subgraph concept bases). The honest read is: this is a scalar
   *   sheaf that captures similarity-weighted consensus and H^1 around loops,
   *   and is strictly more informative than the prior identity-mapped version
   *   (which collapsed to graph Betti numbers ignoring similarity entirely).
   *
   * TODO(sheaf-vector-lift): promote to vector-valued stalks. Steps:
   *   1. Set vertex stalkSpace.dim = EMBED_DIM, edge stalkSpace.dim = EMBED_DIM.
   *   2. Fit an orthogonal map M_{u<-v} from subgraph u's concept basis to
   *      subgraph v's basis (Procrustes alignment of top-k summary embeddings).
   *   3. sourceRestriction = I_{EMBED_DIM}; targetRestriction = sim * M_{u<-v}.
   *   4. Cohomology then captures basis-rotation obstructions, not just
   *      scalar-weight ones.
   *   The TFLOPs cost of SVD over a (num_edges * EMBED_DIM) x (num_subgraphs *
   *   EMBED_DIM) coboundary is the reason this is deferred until restriction
   *   maps actually need vector content — e.g. once cross-subgraph reflection
   *   matching uses per-component projections rather than scalar cosines.
   */
  async buildSheafFromRegistry(): Promise<CellularSheaf> {
    const subgraphs = this.subgraphRegistry.list();

    // Pre-warm: ensure concept centroids exist for every subgraph that has
    // root summaries or entries. Skip pairs where either subgraph has no
    // embeddable content.
    for (const sub of subgraphs) {
      const rootSummaries = sub.summaryIndex
        .list()
        .filter((node) => sub.dag.getParentSummary(node.id) === undefined);
      const ids: Array<{ id: string; text: string }> = [];
      if (rootSummaries.length > 0) {
        for (const node of rootSummaries) {
          if (!sub.cache.getEmbedding(node.id))
            ids.push({ id: node.id, text: node.content });
        }
      } else {
        for (const entry of sub.store.getAll()) {
          if (!sub.cache.getEmbedding(entry.id))
            ids.push({ id: entry.id, text: entry.content });
        }
      }
      /*
       * Batch. This loop was sequential, one round-trip per store entry, which
       * was fine against a local model (~0.02s each) and became the dominant
       * cost of a run once embedding moved to a remote provider (~0.34s each):
       * a single measured cycle spent 183s here. `embedBatch` collapses it to
       * one request per chunk, falling back to sequential when the embedder
       * does not implement it.
       */
      const texts = ids.map(({ text }) => text);
      if (this.#embedder.embedBatch && texts.length > 1) {
        const vectors = await this.#embedder.embedBatch(texts);
        ids.forEach(({ id }, i) => {
          const vec = vectors[i];
          if (vec) sub.cache.seed(id, vec);
        });
      } else {
        for (const { id, text } of ids) {
          const vec = await this.#embedder.embed(text);
          sub.cache.seed(id, vec);
        }
      }
    }

    const getSafeSubspace = (subgraphId: string): Float64Array[] => {
      const subspace = this.subgraphRegistry.getConceptSubspace(subgraphId, 3);
      if (subspace && subspace.length > 0) {
        return subspace;
      }
      // Empty subgraphs never form similarity edges, so only the number of
      // basis vectors matters for their vertex stalk. Do not invent an
      // embedding-provider width here.
      return [Float64Array.of(1.0)];
    };

    const vertices: SheafVertex[] = subgraphs.map((sub) => {
      const P_A = getSafeSubspace(sub.id);
      return {
        id: sub.id as VertexId,
        stalkSpace: { dim: P_A.length, label: sub.name },
      };
    });

    const edges: SheafEdge[] = [];
    const addedEdges = new Set<string>();

    for (const subA of subgraphs) {
      const neighbors: Array<{ subB: (typeof subgraphs)[0]; sim: number }> = [];

      for (const subB of subgraphs) {
        if (subA.id === subB.id) continue;
        const sim = this.subgraphRegistry.conceptSimilarity(subA.id, subB.id);
        if (sim >= 0.4) {
          neighbors.push({ subB, sim });
        }
      }

      // Sort by similarity descending
      neighbors.sort((x, y) => y.sim - x.sim);

      // Take the top 2 neighbors
      const top2 = neighbors.slice(0, 2);
      for (const { subB, sim } of top2) {
        const [sub1, sub2] = subA.id < subB.id ? [subA, subB] : [subB, subA];
        const edgeId = `e-${sub1.id}-${sub2.id}` as EdgeId;
        if (addedEdges.has(edgeId)) continue;
        addedEdges.add(edgeId);

        const P_A = getSafeSubspace(sub1.id);
        const P_B = getSafeSubspace(sub2.id);
        const k_A = P_A.length;
        const k_B = P_B.length;
        const m = Math.min(k_A, k_B);
        const ambientDim = P_A[0]!.length;
        const targetAmbientDim = P_B[0]!.length;
        if (ambientDim === 0 || targetAmbientDim !== ambientDim) {
          throw new Error(
            `Cannot build sheaf edge '${edgeId}': embedding dimensions differ ` +
              `(${sub1.name}=${ambientDim}, ${sub2.name}=${targetAmbientDim}). ` +
              "Re-embed both subgraphs with the same embedding model.",
          );
        }
        for (const [subgraph, subspace] of [
          [sub1, P_A] as const,
          [sub2, P_B] as const,
        ]) {
          const mismatched = subspace.findIndex(
            (vector) => vector.length !== ambientDim,
          );
          if (mismatched >= 0) {
            throw new Error(
              `Cannot build sheaf edge '${edgeId}': subgraph '${subgraph.name}' ` +
                `contains mixed embedding dimensions (${ambientDim} and ` +
                `${subspace[mismatched]!.length}). Re-embed the subgraph with one model.`,
            );
          }
        }

        // Run SVD on combined subspaces to find shared reference basis E of dimension m
        const combined: number[][] = [];
        for (const vec of P_A) {
          combined.push(Array.from(vec));
        }
        for (const vec of P_B) {
          combined.push(Array.from(vec));
        }

        const matrix = new MlMatrix(combined);
        const svd = new SingularValueDecomposition(matrix, {
          autoTranspose: true,
        });
        const V = svd.rightSingularVectors;

        const E: Float64Array[] = [];
        for (let col = 0; col < m; col++) {
          const dir = new Float64Array(ambientDim);
          for (let row = 0; row < ambientDim; row++) {
            dir[row] = V.get(row, col);
          }

          // Resolve SVD sign ambiguity by aligning E[col] with P_A[0]
          let dot = 0;
          for (let i = 0; i < ambientDim; i++) {
            dot += P_A[0]![i]! * dir[i]!;
          }
          if (dot < 0) {
            for (let i = 0; i < ambientDim; i++) {
              dir[i] = -dir[i]!;
            }
          }

          E.push(dir);
        }

        const sourceEntries = new Float64Array(m * k_A);
        const targetEntries = new Float64Array(m * k_B);

        const dotProduct = (v1: Float64Array, v2: Float64Array): number => {
          if (v1.length !== v2.length) {
            throw new Error(
              `Cannot build sheaf edge '${edgeId}': restriction vectors have ` +
                `different dimensions (${v1.length} and ${v2.length}).`,
            );
          }
          let dot = 0;
          for (let i = 0; i < v1.length; i++) {
            dot += v1[i]! * v2[i]!;
          }
          return dot;
        };

        for (let r = 0; r < m; r++) {
          for (let c = 0; c < k_A; c++) {
            sourceEntries[r * k_A + c] = dotProduct(P_A[c]!, E[r]!);
          }
        }

        const weight = Math.max(-1, Math.min(1, sim));
        for (let r = 0; r < m; r++) {
          for (let c = 0; c < k_B; c++) {
            targetEntries[r * k_B + c] = dotProduct(P_B[c]!, E[r]!) * weight;
          }
        }

        edges.push({
          id: edgeId,
          sourceVertex: sub1.id as VertexId,
          targetVertex: sub2.id as VertexId,
          stalkSpace: { dim: m, label: `${sub1.name}<->${sub2.name}` },
          sourceRestriction: {
            sourceVertexId: sub1.id as VertexId,
            edgeId,
            sourceDim: k_A,
            targetDim: m,
            entries: sourceEntries,
          },
          targetRestriction: {
            sourceVertexId: sub2.id as VertexId,
            edgeId,
            sourceDim: k_B,
            targetDim: m,
            entries: targetEntries,
          },
        });
      }
    }

    return new CellularSheaf(vertices, edges);
  }

  /**
   * stagedQuery(query) — Grounding -> Entity -> Synthesis staged query protocol (Move C2)
   */
  async stagedQuery(query: string, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new Error("Aborted");

    // Stage 1: Grounding/Selection
    const ranked = await this.subgraphRegistry.route(query, this.#embedder);
    const topRanked = ranked[0];
    const topSubgraph = topRanked
      ? this.subgraphRegistry.get(topRanked.subgraphId)
      : this.subgraphRegistry.activeSubgraph;
    if (!topSubgraph) {
      throw new Error("[ORCH] No valid subgraphs available for staged query");
    }

    console.log(
      `[ORCH] Staged Query Grounding: Selected Subgraph '${topSubgraph.name}' (${topSubgraph.id}) with score ${topRanked?.score.toFixed(3) ?? "N/A"}`,
    );

    // Stage 2: Entity ID / Target Identification
    const rootSummaries = topSubgraph.summaryIndex
      .list()
      .filter(
        (node) => topSubgraph.dag.getParentSummary(node.id) === undefined,
      );
    const candidates =
      rootSummaries.length > 0
        ? rootSummaries.map((n) => ({
            id: n.id,
            content: n.content,
            type: "summary" as const,
          }))
        : topSubgraph.store.getAll().map((e) => ({
            id: e.id,
            content: e.content,
            type: "entry" as const,
          }));

    if (candidates.length === 0) {
      return "No context found to answer query.";
    }

    const queryVector = await this.#embedder.embed(query, signal);
    let bestCandidate: (typeof candidates)[0] | null = null;
    let maxSim = -1.0;

    for (const cand of candidates) {
      let vec = topSubgraph.cache.getEmbedding(cand.id);
      if (!vec) {
        vec = await this.#embedder.embed(cand.content, signal);
        topSubgraph.cache.seed(cand.id, vec);
      }
      const sim = cosineSimilarity(queryVector, vec);
      if (sim > maxSim) {
        maxSim = sim;
        bestCandidate = cand;
      }
    }

    console.log(
      `[ORCH] Staged Query Entity ID: Best target is ${bestCandidate?.type} '${bestCandidate?.id}' with similarity ${maxSim.toFixed(3)}`,
    );

    // Stage 3: Synthesis
    let contextText = "";
    if (bestCandidate) {
      if (bestCandidate.type === "summary") {
        const originalEntries = topSubgraph.dag.getEntriesForSummary(
          bestCandidate.id,
        );
        contextText = originalEntries.map((e) => e.content).join("\n\n");
      } else {
        contextText = bestCandidate.content;
      }
    }

    if (this.#compressor && typeof this.#compressor.synthesize === "function") {
      return await this.#compressor.synthesize(query, contextText);
    }

    return `Synthesized answer based on context:\n${contextText}`;
  }
}
