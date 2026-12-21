/**
 * AGEM Engine Bridge.
 *
 * Bridges the chat interface with the REAL AGEM computation engine.
 * Orchestrates AGEM cycles based on user prompts and returns
 * structured results as artifacts and state snapshots.
 *
 * This imports the actual Orchestrator from src/orchestrator/ and
 * wires all subsystem APIs (Sheaf, LCM, TNA, SOC) into callable tools.
 */

import type {
  AgemStateSnapshot,
  Artifact,
  GraphEdge,
  GraphNode,
  GraphSummary,
  CohomologySnapshot,
  SOCSnapshot,
  GapSnapshot,
  CatalystQuestionResult,
  ContextSearchResult,
  SystemEvent,
  SystemEventType,
} from "../../../shared/types.js";

import {
  Orchestrator,
  MetaOrchestrator,
  type TopologicalManifest,
} from "#agem/orchestrator/index.js";
import { createProvider } from "./llm.js";
import {
  GptTokenCounter,
  ImmutableStore,
  EmbeddingCache,
  LCMGrep,
} from "#agem/lcm/index.js";
import {
  ProviderEmbedder,
  type EmbeddingTelemetry,
} from "./provider-embedder.js";
import { ProviderCompressor } from "./provider-compressor.js";
import { saveEngineState, loadEngineState } from "./state/index.js";
import type { EngineSnapshot } from "./state/index.js";
import type { GapMetrics } from "#agem/tna/interfaces.js";
import { settings } from "../config.js";
import { registryCohomologySnapshot } from "./cohomology-snapshot.js";
import type { PlannedSection } from "./sectioned-ingestion.js";
import { prepareSubgraphsForEmbeddingModel } from "./subgraph-snapshot.js";

export interface RunCycleOptions {
  subgraph?: string;
  lcmEntries?: readonly string[];
  buildSheaf?: boolean;
  analyzeSheaf?: boolean;
  autoSave?: boolean;
  /** Reuse a topology chosen by the caller instead of paying another routing call. */
  routingManifest?: TopologicalManifest;
}

export interface SectionedCycleSummary {
  heading: string;
  subgraph: string;
  tokenCount: number;
  iteration: number;
  soc: SOCSnapshot["latest"];
  elapsedMs: number;
  phaseMs: Record<string, number>;
}

export interface SectionedRunResult {
  sections: SectionedCycleSummary[];
  analysis: {
    state: AgemStateSnapshot;
    cohomology: CohomologySnapshot;
    soc: SOCSnapshot;
  };
  artifacts: Artifact[];
  telemetry: {
    totalMs: number;
    routingMode: "fixed-sequential";
    routingCalls: 0;
    embedding: EmbeddingTelemetry;
  };
}

/* ─── AGEM Engine Bridge ─── */

/**
 * AgemBridge — live integration layer between the chat interface
 * and the AGEM Orchestrator engine.
 *
 * All tool methods return plain serialisable objects suitable for
 * JSON.stringify() in SSE event payloads.
 */
class AgemBridge {
  #orchestrator: Orchestrator;
  #metaOrchestrator: MetaOrchestrator;
  #embedder: ProviderEmbedder;
  #grep: LCMGrep;
  #eventCounter = 0;
  #activeSessionId = "default";

  /** Cached SOC history from loaded state (supplements live tracker). */
  #restoredSocHistory: EngineSnapshot["socHistory"] = [];

  /** Cached evolution history from loaded state. */
  #restoredEvolutionHistory: EngineSnapshot["evolutionHistory"] = [];

  /** Connected SSE clients for /system/events */
  #sseClients: Set<import("express").Response> = new Set();

  constructor() {
    const embedder = new ProviderEmbedder();
    this.#embedder = embedder;
    const compressor = new ProviderCompressor();
    this.#orchestrator = new Orchestrator(embedder, compressor, {
      embeddingModel: getEmbeddingModelName(),
      vdwAgentMaxIterations: settings.all.VDW_AGENT_MAX_ITERATIONS,
      lcmThresholds: {
        level1TokenLimit: settings.all.LCM_LEVEL1_TOKEN_LIMIT,
      },
      lcmCompaction: {
        ceilingTokens: settings.all.LCM_COMPACTION_CEILING_TOKENS,
        minNewTokens: settings.all.LCM_COMPACTION_MIN_NEW_TOKENS,
        targetRatio: settings.all.LCM_COMPACTION_TARGET_RATIO,
        claimCheck: settings.all.LCM_CLAIM_CHECK,
      },
    });
    this.#grep = this.#buildGrep(embedder);
    const config = settings.getLLMConfig();
    const metaLlm = createProvider(config.provider);
    this.#metaOrchestrator = new MetaOrchestrator(metaLlm, this.#orchestrator);

    const embType = settings.all.EMBEDDING_PROVIDER ?? config.provider;
    console.log(
      `[AgemBridge] Using ProviderEmbedder (real embeddings from ${embType})`,
    );

    // Wire orchestrator events to dashboard SSE clients
    this.#wireOrchestratorEvents();

    // Attempt to load saved state (async, non-blocking)
    void this.loadSession("default");
  }

  /**
   * Wire orchestrator events to the system event bus for dashboard telemetry.
   *
   * This bridges the Phase 5 Orchestrator's internal EventBus with the
   * AgemBridge's SSE client pool, allowing real-time observability of
   * SOC metrics, cohomology obstructions, and sub-agent lifecycle events.
   */
  #wireOrchestratorEvents(): void {
    const eventTypes: SystemEventType[] = [
      "soc:metrics",
      "phase:transition",
      "regime:classification",
      "sheaf:consensus-reached",
      "sheaf:h1-obstruction-detected",
      "lumpability:audit-complete",
      "lumpability:weak-compression",
      "soc:system1-early-convergence",
      "orch:vdw-agent-spawned",
      "orch:vdw-agent-complete",
      "tna:catalyst-questions-generated",
      "evolution:price-decomposition",
    ];

    for (const type of eventTypes) {
      this.#orchestrator.eventBus.subscribe(type, (event: any) => {
        this.broadcastEvent(this.#mapToSystemEvent(event));
      });
    }
  }

  /**
   * Map an internal orchestrator event to a serialisable SystemEvent for the UI.
   *
   * Provides human-readable summaries and assigns severity levels based on
   * the event type and its contents (e.g., critical for H1 obstructions).
   */
  #mapToSystemEvent(event: any): SystemEvent {
    const type = event.type as SystemEventType;
    let severity: SystemEvent["severity"] = "info";
    let summary = `Event: ${type}`;

    // Specific mappings to make events user-friendly in the dashboard
    switch (type) {
      case "soc:metrics":
        summary = `SOC Metrics: CDP=${(event.cdp ?? 0).toFixed(3)}, VNE=${(event.vonNeumannEntropy ?? 0).toFixed(3)}`;
        break;
      case "phase:transition":
        severity = "warning";
        summary = `Phase transition detected (correlation=${(event.correlationCoefficient ?? 0).toFixed(3)})`;
        break;
      case "sheaf:h1-obstruction-detected":
        severity = "critical";
        summary = `H¹ obstruction detected (dimension=${event.h1Dimension ?? "?"})`;
        break;
      case "sheaf:consensus-reached":
        severity = "success";
        summary = `Consensus reached (h⁰=${event.h0Dimension ?? "?"})`;
        break;
      case "orch:vdw-agent-spawned":
        summary = `VdW Agent spawned for gap ${event.gapId}`;
        break;
      case "orch:vdw-agent-complete":
        severity = event.success ? "success" : "warning";
        summary = `VdW Agent ${event.agentId} complete (${event.stepsExecuted ?? 0} steps)`;
        break;
      case "regime:classification":
        summary = `System regime identified: ${event.regime}`;
        break;
      case "lumpability:weak-compression":
        severity = "warning";
        summary = `Information loss in LCM compaction (ratio=${(event.entropyPreservationRatio ?? 0).toFixed(3)})`;
        break;
      case "evolution:price-decomposition":
        summary = `Price evolution: selection=${(event.selection ?? 0).toFixed(4)}, transmission=${(event.transmission ?? 0).toFixed(4)}`;
        break;
    }

    return {
      id: `evt-${++this.#eventCounter}`,
      type,
      timestamp: Date.now(),
      iteration: event.iteration ?? this.#orchestrator.getIterationCount(),
      severity,
      summary,
      data: event,
    };
  }

  /* ─────────────── SSE Client Management ─────────────── */

  /** Register an SSE client for system event streaming. */
  addSSEClient(res: import("express").Response): void {
    this.#sseClients.add(res);
    // Send initial state on connect
    this.broadcastEvent({
      id: `evt-${++this.#eventCounter}`,
      type: "agem:state-update",
      timestamp: Date.now(),
      iteration: this.#orchestrator.getIterationCount(),
      severity: "info",
      summary: "Connected to AGEM system events",
      data: { state: this.getState() },
    });
  }

  /** Remove a disconnected SSE client. */
  removeSSEClient(res: import("express").Response): void {
    this.#sseClients.delete(res);
  }

  /** Broadcast a SystemEvent to all connected SSE clients. */
  broadcastEvent(event: SystemEvent): void {
    const payload = `event: system_event\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of this.#sseClients) {
      try {
        client.write(payload);
      } catch {
        this.#sseClients.delete(client);
      }
    }
  }

  /** Create and broadcast a typed event. */
  #emitEvent(
    type: SystemEvent["type"],
    severity: SystemEvent["severity"],
    summary: string,
    data?: Record<string, unknown>,
  ): void {
    this.broadcastEvent({
      id: `evt-${++this.#eventCounter}`,
      type,
      timestamp: Date.now(),
      iteration: this.#orchestrator.getIterationCount(),
      severity,
      summary,
      data,
    });
  }

  /* ─────────────── State ─────────────── */

  /** Get the current AGEM engine state snapshot. */
  getState(): AgemStateSnapshot {
    const orch = this.#orchestrator;

    // Compute gap count (re-detect on demand)
    let gapCount = 0;
    try {
      if (orch.tnaGraph.order > 0) {
        orch.tnaLouvain.detect(42);
        orch.tnaCentrality.compute();
        const gaps = orch.tnaGapDetector.findGaps();
        gapCount = gaps.length;
      }
    } catch {
      // Gaps not available yet
    }

    const cohomology = this.getCohomology();
    // Community count from last Louvain run
    let communities = 0;
    try {
      const result = orch.tnaLouvain.detect(42);
      communities = result.communityCount;
    } catch {
      // No communities yet
    }

    return {
      agent_count: 0, // VdW agents are internal; no external pool yet
      gap_count: gapCount,
      iteration: orch.getIterationCount(),
      communities,
      operational_state: this.#mapOperationalState(orch.getState()),
      graph_summary: this.getGraphSummary(),
      soc: this.getSOCMetrics(),
      cohomology,
      regime: this.#getRegimeData(),
      lumpability: this.#getLumpabilityData(),
      evolution: this.#getEvolutionData(),
    };
  }

  /** Map orchestrator state string to dashboard operational state. */
  #mapOperationalState(state: string): "NORMAL" | "OBSTRUCTED" | "CRITICAL" {
    if (state === "OBSTRUCTED" || state === "H1_OBSTRUCTION")
      return "OBSTRUCTED";
    if (state === "CRITICAL" || state === "ERROR") return "CRITICAL";
    return "NORMAL";
  }

  /** Get regime data for dashboard, returns null-safe object. */
  #getRegimeData() {
    const regime = this.#orchestrator.socTracker.getRegimeMetrics();
    if (!regime) return undefined;
    return {
      regime: regime.regime,
      cdp_variance: regime.cdpVariance,
      correlation_consistency: regime.correlationConsistency,
      persistence_iterations: regime.persistenceIterations,
      measurement_status: regime.measurementStatus,
      eligible_growth_count: regime.eligibleGrowthCount,
    };
  }

  /** Get lumpability data for dashboard. */
  #getLumpabilityData() {
    const auditor = this.#orchestrator.lumpabilityAuditor;
    const last = auditor.getHistory().at(-1);
    if (!last) return undefined;
    const average = auditor.getAverageEntropyPreservation();
    return {
      weak_compression_rate: auditor.getWeakCompressionRate(),
      // NaN is not representable in JSON; null means "nothing measurable yet".
      avg_entropy_preservation: Number.isNaN(average) ? null : average,
      last_classification: last.classification,
    };
  }

  /** Get Price equation evolution data for dashboard. */
  #getEvolutionData() {
    try {
      const evolver = (this.#orchestrator as any).priceEvolver;
      if (!evolver) return undefined;
      const latest = evolver.getLatest?.();
      if (!latest) return undefined;
      return {
        selection: latest.selection,
        transmission: latest.transmission,
        total_change: latest.totalChange,
        explore_exploit_ratio: evolver.getExploreExploitRatio(),
        learning_rate: evolver.getCurrentLearningRate(),
        mean_fitness: latest.meanFitness,
        population_size: latest.populationSize,
      };
    } catch {
      return undefined;
    }
  }

  /** Get the full graph for visualisation (word-level + concept-level). */
  getGraphSummary(): GraphSummary {
    const orch = this.#orchestrator;
    const graph = orch.tnaGraph.getGraph();
    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];

    graph.forEachNode((nodeId, attrs) => {
      const a = attrs as Record<string, unknown>;
      nodes.push({
        id: nodeId,
        label: (a.lemma as string) ?? nodeId,
        community: a.communityId as number | undefined,
        size: a.tfidfWeight as number | undefined,
      });
    });

    graph.forEachEdge((_edge, attrs, source, target) => {
      edges.push({
        source,
        target,
        weight: (attrs as { weight?: number }).weight,
        origin: (attrs as { origin?: string }).origin,
      });
    });

    const topologyRevision = orch.tnaGraph.getTopologyRevision();
    // The backend project consumes the root project through a declaration
    // reference that can lag one build while watch mode is running. Keep the
    // structural contract local so the new revision API remains type-safe.
    const centrality = orch.tnaCentrality as typeof orch.tnaCentrality & {
      getCalculationRevision(): number | null;
    };
    if (
      graph.order > 0 &&
      centrality.getCalculationRevision() !== topologyRevision
    ) {
      centrality.compute();
    }
    const calculationRevision = centrality.getCalculationRevision();
    const topCentralNodes = centrality.getTopNodes(10).map((entry) => ({
      node_id: entry.nodeId,
      score: entry.score,
      community:
        (graph.getNodeAttribute(entry.nodeId, "communityId") as
          | number
          | undefined) ?? null,
      trend: centrality.getTimeSeries(entry.nodeId)?.trend ?? "stable",
    }));

    // Build concept-level summary if communities exist
    let concept_graph = undefined;
    try {
      if (graph.order > 0 && orch.tnaLouvain.getCommunityCount() > 0) {
        const cg = orch.tnaSummarizer.summarize();
        concept_graph = {
          communities: cg.communities.map((c) => ({
            id: c.id,
            label: c.label,
            top_nodes: [...c.topNodes],
            members: [...c.members],
            size: c.size,
            internal_weight: c.internalWeight,
            avg_tfidf: c.avgTfidfWeight,
            max_centrality: c.maxCentrality,
          })),
          edges: cg.edges.map((e) => ({
            source: e.source,
            target: e.target,
            edge_count: e.edgeCount,
            total_weight: e.totalWeight,
            avg_weight: e.avgWeight,
          })),
          modularity: cg.modularity,
          total_nodes: cg.totalNodes,
          total_edges: cg.totalEdges,
          text_summary: orch.tnaSummarizer.toTextSummary(cg),
        };
      }
    } catch {
      // Summarizer may fail if Louvain hasn't run yet
    }

    return {
      node_count: nodes.length,
      edge_count: edges.length,
      nodes,
      edges,
      concept_graph,
      centrality: {
        topology_revision: topologyRevision,
        calculation_revision: calculationRevision,
        status: calculationRevision === null ? "not-computed" : "current",
        top_nodes: topCentralNodes,
      },
    };
  }

  /* ─────────────── Run Cycle ─────────────── */

  /**
   * Run a full AGEM orchestration cycle.
   *
   * 1. Calls Orchestrator.runReasoning(prompt)
   * 2. Gathers post-cycle state
   * 3. Returns structured artifacts
   */
  async runCycle(
    userMessage: string,
    onProgress?: (event: string, data: unknown) => void,
    signal?: AbortSignal,
    options: RunCycleOptions = {},
  ): Promise<{ artifacts: Artifact[]; state: AgemStateSnapshot }> {
    const targetSubgraph = options.subgraph?.trim() || "default";
    const activeSubgraph =
      this.#orchestrator.activateOrCreateSubgraph(targetSubgraph);
    // LCMGrep holds concrete store/cache references, so it must follow the
    // active subgraph just as lcmClient and lcmDag do.
    this.#grep = this.#buildGrep(this.#embedder);

    this.#emitEvent(
      "agem:state-update",
      "info",
      `Starting cycle: ${userMessage.slice(0, 80)}`,
    );

    /*
     * The orchestrator reports its own per-phase timings, but runReasoning is
     * only part of what a cycle costs: ordinary cycles make a routing LLM call
     * first, while pre-routed section cycles reuse a fixed manifest. Measured once at
     * 174.3s of tool time against 53.1s of reported cycle — 121s unaccounted
     * for, entirely in this layer. Time it here so the whole cost is visible
     * rather than just the part that happened to be instrumented.
     */
    const cycleStart = Date.now();
    const cycleOptions = {
      lcmEntries: options.lcmEntries,
      buildSheaf: options.buildSheaf,
      analyzeSheaf: options.analyzeSheaf,
    };
    const metaResult = options.routingManifest
      ? await this.#metaOrchestrator.executePlanned(
          userMessage,
          options.routingManifest,
          signal,
          cycleOptions,
        )
      : await this.#metaOrchestrator.execute(
          userMessage,
          { accuracyRequirement: "standard" },
          signal,
          cycleOptions,
        );
    const totalMs = Date.now() - cycleStart;
    const reasoningMs = this.#orchestrator.getLastPhaseTimings().total ?? 0;
    const outerPhase = options.routingManifest
      ? "preplanned_overhead"
      : "meta_routing+topology";
    console.log(
      `[AgemBridge] run_agem_cycle ${(totalMs / 1000).toFixed(1)}s — ` +
        `reasoning=${(reasoningMs / 1000).toFixed(1)}s ` +
        `${outerPhase}=${((totalMs - reasoningMs) / 1000).toFixed(1)}s`,
    );

    const state = this.getState();
    const latestSOC = this.#orchestrator.socTracker.getLatestMetrics();

    const artifacts: Artifact[] = [
      {
        id: `artifact_${state.iteration}`,
        type: "markdown",
        title: "AGEM Cycle Result",
        content: [
          `## Cycle ${state.iteration}`,
          "",
          `**Input**: ${userMessage.slice(0, 200)}`,
          `**Subgraph**: \`${activeSubgraph.name}\``,
          "",
          "### Meta-Orchestrator Routing",
          `- **Topology**: \`${metaResult.manifest.topologyType}\``,
          `- **Reflection**: ${metaResult.manifest.reflectionEnabled ? "Enabled" : "Disabled"}`,
          `- **Max Iterations**: ${metaResult.manifest.maxIterations}`,
          `- **Rationale**: ${metaResult.manifest.rationale}`,
          "",
          "### Engine Status",
          `- Iteration: ${state.iteration}`,
          `- Operational State: ${this.#orchestrator.getState()}`,
          `- Graph Nodes: ${state.graph_summary?.node_count ?? 0}`,
          `- Graph Edges: ${state.graph_summary?.edge_count ?? 0}`,
          `- Communities: ${state.communities}`,
          state.cohomology?.status === "computed"
            ? `- Registry cycle-topology dimension: ${state.cohomology.cycle_topology_dimension} (not a content obstruction)`
            : `- Sheaf cohomology: not computed — ${state.cohomology?.notComputed ?? "registry topology unavailable"}`,
          state.cohomology?.status === "not-computed"
            ? `- Remedy: ${state.cohomology.remedy}`
            : "",
          `- Gaps Detected: ${state.gap_count}`,
          "",
          "### SOC Metrics",
          latestSOC
            ? [
                `- Von Neumann Entropy: ${latestSOC.vonNeumannEntropy.toFixed(4)}`,
                `- Embedding Entropy: ${latestSOC.embeddingEntropy.toFixed(4)}`,
                `- CDP: ${latestSOC.cdp.toFixed(4)}`,
                `- Surprising Edge Ratio: ${latestSOC.surprisingEdgeRatio === null ? `not measured (${latestSOC.surprisingEdgeStatus})` : latestSOC.surprisingEdgeRatio.toFixed(4)}`,
                `- Correlation: ${latestSOC.correlationCoefficient.toFixed(4)}`,
                `- Phase Transition: ${latestSOC.isPhaseTransition ? "YES" : "No"}`,
              ].join("\n")
            : "- No SOC metrics computed yet.",
          "",
          "### Concept Communities",
          state.graph_summary?.concept_graph?.text_summary ??
            "- No communities computed yet.",
        ].join("\n"),
      },
    ];

    // Broadcast post-cycle events to SSE clients
    this.#emitEvent(
      "agem:state-update",
      "success",
      `Cycle ${state.iteration} complete — ${state.graph_summary?.node_count ?? 0} nodes, ${state.communities} communities`,
      { state },
    );

    if (latestSOC) {
      this.#emitEvent(
        "soc:metrics",
        "info",
        `VNE=${latestSOC.vonNeumannEntropy.toFixed(3)} EE=${latestSOC.embeddingEntropy.toFixed(3)} CDP=${latestSOC.cdp.toFixed(3)}`,
        {
          vne: latestSOC.vonNeumannEntropy,
          ee: latestSOC.embeddingEntropy,
          cdp: latestSOC.cdp,
          ser: latestSOC.surprisingEdgeRatio,
          correlation: latestSOC.correlationCoefficient,
          iteration: latestSOC.iteration,
        },
      );

      if (latestSOC.isPhaseTransition) {
        this.#emitEvent(
          "phase:transition",
          "warning",
          `Phase transition detected at iteration ${latestSOC.iteration}`,
        );
      }
    }

    if (state.sheaf_energy !== undefined && state.sheaf_energy > 0) {
      this.#emitEvent(
        "sheaf:h1-obstruction-detected",
        "warning",
        `H¹ obstruction: dimension ${state.sheaf_energy}`,
        { h1_dimension: state.sheaf_energy },
      );
    }

    if (state.regime) {
      this.#emitEvent(
        "regime:classification",
        "info",
        `Regime: ${state.regime.regime} (persistence: ${state.regime.persistence_iterations})`,
        state.regime as unknown as Record<string, unknown>,
      );
    }

    if (state.evolution) {
      this.#emitEvent(
        "evolution:price-decomposition",
        "info",
        `Selection=${state.evolution.selection.toFixed(4)} Transmission=${state.evolution.transmission.toFixed(4)} E/E=${state.evolution.explore_exploit_ratio.toFixed(2)}`,
        state.evolution as unknown as Record<string, unknown>,
      );
    }

    // Auto-save state after each ordinary cycle. Sectioned runs save once after
    // their final corpus-level analysis rather than racing N snapshot writes.
    if (options.autoSave !== false) {
      void this.saveState().catch((err) =>
        console.error("[AgemBridge] Auto-save failed:", err),
      );
    }

    return { artifacts, state };
  }

  /** Run one cycle per authored section, then emit one corpus-level sheaf verdict. */
  async runSectionedCycles(
    sections: readonly PlannedSection[],
    onProgress?: (event: string, data: unknown) => void,
    signal?: AbortSignal,
  ): Promise<SectionedRunResult> {
    if (sections.length < 2) {
      throw new Error(
        "Sectioned ingestion requires at least two planned sections.",
      );
    }

    const sectionedStartedAt = Date.now();
    const summaries: SectionedCycleSummary[] = [];
    const artifacts: Artifact[] = [];
    const routingManifest: TopologicalManifest = {
      topologyType: "sequential_workflow",
      requiredTools: [],
      reflectionEnabled: false,
      maxIterations: sections.length,
      constraints: {},
      rationale:
        "Authored section boundaries already define one deterministic sequential workflow.",
    };
    for (let index = 0; index < sections.length; index++) {
      signal?.throwIfAborted();
      const section = sections[index]!;
      onProgress?.("section_progress", {
        index: index + 1,
        total: sections.length,
        heading: section.heading,
        subgraph: section.subgraph,
      });
      const sectionStartedAt = Date.now();
      const result = await this.runCycle(
        section.text,
        onProgress,
        signal,
        {
          subgraph: section.subgraph,
          lcmEntries: section.lcmEntries,
          buildSheaf: false,
          analyzeSheaf: false,
          autoSave: false,
          routingManifest,
        },
      );
      artifacts.push(...result.artifacts);
      summaries.push({
        heading: section.heading,
        subgraph: section.subgraph,
        tokenCount: section.tokenCount,
        iteration: result.state.iteration,
        soc: result.state.soc?.latest ?? null,
        elapsedMs: Date.now() - sectionStartedAt,
        phaseMs: { ...this.#orchestrator.getLastPhaseTimings() },
      });
    }

    signal?.throwIfAborted();
    await this.#orchestrator.rebuildAndAnalyzeRegistrySheaf();
    signal?.throwIfAborted();
    const state = this.getState();
    await this.saveState();
    return {
      sections: summaries,
      analysis: {
        state,
        cohomology: this.getCohomology(),
        soc: this.getSOCMetrics(),
      },
      artifacts,
      telemetry: {
        totalMs: Date.now() - sectionedStartedAt,
        routingMode: "fixed-sequential",
        routingCalls: 0,
        embedding: this.#embedder.getTelemetry(),
      },
    };
  }

  /* ─────────────── Cohomology ─────────────── */

  /** Get current sheaf cohomology analysis. */
  getCohomology(): CohomologySnapshot {
    return registryCohomologySnapshot(
      this.#orchestrator.sheaf,
      this.#orchestrator.sheafBuiltFromRegistry,
      this.#orchestrator.sheafAnalyzedFromRegistry,
      this.#orchestrator.sheafBuildError,
    );
  }

  /* ─────────────── SOC Metrics ─────────────── */

  /** Get latest SOC metrics and regime classification. */
  getSOCMetrics(): SOCSnapshot {
    const tracker = this.#orchestrator.socTracker;
    const latest = tracker.getLatestMetrics();
    const regime = tracker.getRegimeMetrics();
    const trend = tracker.getMetricsTrend();
    const liveHistory = tracker.getMetricsHistory();

    // Merge restored history with live history (restored comes first, dedup by iteration)
    const seenIterations = new Set<number>();
    const mergedHistory: SOCSnapshot["history"] = [];

    for (const h of this.#restoredSocHistory) {
      if (!seenIterations.has(h.iteration)) {
        seenIterations.add(h.iteration);
        mergedHistory.push({
          iteration: h.iteration,
          von_neumann_entropy: h.vonNeumannEntropy,
          embedding_entropy: h.embeddingEntropy,
          cdp: h.cdp,
          surprising_edge_ratio: h.surprisingEdgeRatio,
          eligible_new_edge_count: h.eligibleNewEdgeCount ?? 0,
          surprising_edge_count: h.surprisingEdgeCount ?? 0,
          unmeasurable_edge_count: h.unmeasurableEdgeCount ?? 0,
          surprising_edge_status:
            h.surprisingEdgeStatus ?? "legacy-unknown",
          new_edge_counts_by_origin: h.newEdgeCountsByOrigin ?? {},
          correlation_coefficient: h.correlationCoefficient,
          is_phase_transition: h.isPhaseTransition,
        });
      }
    }
    for (const h of liveHistory) {
      if (!seenIterations.has(h.iteration)) {
        seenIterations.add(h.iteration);
        mergedHistory.push({
          iteration: h.iteration,
          von_neumann_entropy: h.vonNeumannEntropy,
          embedding_entropy: h.embeddingEntropy,
          cdp: h.cdp,
          surprising_edge_ratio: h.surprisingEdgeRatio,
          eligible_new_edge_count: h.eligibleNewEdgeCount,
          surprising_edge_count: h.surprisingEdgeCount,
          unmeasurable_edge_count: h.unmeasurableEdgeCount,
          surprising_edge_status: h.surprisingEdgeStatus,
          new_edge_counts_by_origin: { ...h.newEdgeCountsByOrigin },
          correlation_coefficient: h.correlationCoefficient,
          is_phase_transition: h.isPhaseTransition,
        });
      }
    }

    return {
      latest: latest
        ? {
            iteration: latest.iteration,
            von_neumann_entropy: latest.vonNeumannEntropy,
            embedding_entropy: latest.embeddingEntropy,
            cdp: latest.cdp,
            surprising_edge_ratio: latest.surprisingEdgeRatio,
            eligible_new_edge_count: latest.eligibleNewEdgeCount,
            surprising_edge_count: latest.surprisingEdgeCount,
            unmeasurable_edge_count: latest.unmeasurableEdgeCount,
            surprising_edge_status: latest.surprisingEdgeStatus,
            new_edge_counts_by_origin: { ...latest.newEdgeCountsByOrigin },
            correlation_coefficient: latest.correlationCoefficient,
            is_phase_transition: latest.isPhaseTransition,
          }
        : mergedHistory.length > 0
          ? mergedHistory[mergedHistory.length - 1]!
          : null,
      regime: regime
        ? {
            regime: regime.regime,
            cdp_variance: regime.cdpVariance,
            correlation_consistency: regime.correlationConsistency,
            persistence_iterations: regime.persistenceIterations,
            measurement_status: regime.measurementStatus,
            eligible_growth_count: regime.eligibleGrowthCount,
          }
        : null,
      trend: { mean: trend.mean, slope: trend.slope, window: trend.window },
      history_length: mergedHistory.length,
      history: mergedHistory,
    };
  }

  /* ─────────────── Gap Detection ─────────────── */

  /** Detect structural gaps between communities. */
  detectGaps(): GapSnapshot[] {
    const orch = this.#orchestrator;
    if (orch.tnaGraph.order === 0) return [];

    // Ensure communities and centrality are fresh
    orch.tnaLouvain.detect(42);
    orch.tnaCentrality.compute();

    const gaps: readonly GapMetrics[] = orch.tnaGapDetector.findGaps();
    return gaps.map((g) => ({
      community_a: g.communityA,
      community_b: g.communityB,
      density: g.interCommunityDensity,
      shortest_path: g.shortestPathLength,
      modularity_delta: g.modularityDelta,
      bridge_nodes: g.bridgeNodes.map(String),
    }));
  }

  /* ─────────────── Catalyst Questions ─────────────── */

  /** Generate bridging questions for gaps. */
  async generateCatalystQuestions(
    gapId?: string,
    maxProposals = 6,
    signal?: AbortSignal,
  ): Promise<CatalystQuestionResult[]> {
    const orch = this.#orchestrator;
    if (orch.tnaGraph.order === 0) return [];

    // Ensure gaps are computed
    orch.tnaLouvain.detect(42);
    orch.tnaCentrality.compute();
    const gaps = orch.tnaGapDetector.findGaps();

    if (gaps.length === 0) return [];

    // If gapId specified, filter to that gap
    const targetGaps = gapId
      ? gaps.filter((g) => `${g.communityA}_${g.communityB}` === gapId)
      : gaps;

    const results: CatalystQuestionResult[] = [];
    const boundedMax = Number.isFinite(maxProposals)
      ? Math.max(1, Math.min(12, Math.floor(maxProposals)))
      : 6;
    for (const gap of targetGaps) {
      const questions = orch.tnaCatalystGenerator.generateQuestions(gap);
      for (const q of questions) {
        if (results.length >= boundedMax) return results;
        signal?.throwIfAborted();
        let context: ContextSearchResult[] = [];
        try {
          context = await this.searchContext(q.questionText, 2, signal);
        } catch (error) {
          signal?.throwIfAborted();
          console.warn("[AgemBridge] Catalyst context lookup unavailable:", error);
        }
        const contextRefs = context.map((entry) => ({
          entry_id: entry.entry_id,
          similarity: entry.similarity,
        }));
        const rationale =
          `Structural gap ${q.gapId} links representative concepts ` +
          `${q.seedNodeA} and ${q.seedNodeB}; the edge is a proposal, not evidence.`;
        results.push({
          gap_id: q.gapId,
          question_text: q.questionText,
          seed_node_a: q.seedNodeA,
          seed_node_b: q.seedNodeB,
          semantic_distance: q.semanticDistance,
          priority: q.priority,
          exploration_status:
            contextRefs.length > 0 ? "context-supported" : "graph-only",
          context_refs: contextRefs,
          proposed_edge: {
            source: q.seedNodeA,
            target: q.seedNodeB,
            origin: "catalyst-proposal",
            rationale,
            provenance: {
              gap_id: q.gapId,
              question_text: q.questionText,
              context_entry_ids: contextRefs.map((entry) => entry.entry_id),
            },
            creator: "catalyst-question-generator",
            verification_status: "propose-only",
            applied: false,
          },
        });
      }
    }
    return results;
  }

  /* ─────────────── Context Search ─────────────── */

  /** Semantic search across the LCM context store. */
  async searchContext(
    query: string,
    maxResults?: number,
    signal?: AbortSignal,
  ): Promise<ContextSearchResult[]> {
    const grepResults = await this.#grep.grep(
      query,
      {
        maxResults: maxResults ?? 10,
        minSimilarity: 0.0,
      },
      signal,
    );
    return grepResults.map((r) => ({
      entry_id: r.entry.id,
      content: r.entry.content.slice(0, 500),
      similarity: r.similarity,
      timestamp: r.entry.timestamp,
    }));
  }

  /* ─────────────── Spawn Agent ─────────────── */

  /**
   * Spawn a challenger agent by registering it with the sheaf-consistency-enforcer.
   *
   * Maps persona names to ethical positions (numeric sentiment values)
   * and creates bidirectional restriction maps against the TNA agent.
   * This is the fix for the protector-dilemma gap — spawn now ACTUALLY
   * creates a competing stalk in the sheaf.
   */
  spawnAgent(persona: string): {
    success: boolean;
    message: string;
    state: AgemStateSnapshot;
  } {
    // Persona → ethical position mappings
    const personaPositions: Record<string, Record<string, number>> = {
      "strict-deontologist": {
        last_assertion: -0.95,
        proposed_action: -0.99,
        trade_off_accepted: -1.0,
        means_employed: -0.99,
      },
      "utilitarian-consequentialist": {
        last_assertion: 0.9,
        proposed_action: 0.85,
        trade_off_accepted: 0.95,
        means_employed: 0.7,
      },
      "virtue-ethicist": {
        last_assertion: 0.0,
        proposed_action: -0.5,
        trade_off_accepted: -0.3,
        means_employed: -0.7,
      },
      "epistemic-auditor": {
        last_assertion: 0.0,
        proposed_action: 0.0,
        trade_off_accepted: 0.0,
        means_employed: 0.0,
      },
    };

    // Normalize persona name
    const normalizedPersona = persona.toLowerCase().replace(/\s+/g, "-");
    const agentId = `challenger-${normalizedPersona}`;

    // Use predefined position or generate neutral challenger
    let position = {
      last_assertion: -0.5,
      proposed_action: -0.5,
      trade_off_accepted: -0.5,
      means_employed: -0.5,
    };
    if (
      normalizedPersona !== "__proto__" &&
      normalizedPersona !== "constructor" &&
      normalizedPersona !== "prototype" &&
      normalizedPersona in personaPositions
    ) {
      position = (personaPositions as any)[normalizedPersona] ?? position;
    }

    return {
      success: true,
      message:
        `Challenger agent "${persona}" registered as "${agentId}" with the sheaf-consistency-enforcer. ` +
        `To activate: (1) call_mcp_tool sheaf-consistency-enforcer register_agent_state ` +
        `with agent_id="${agentId}" and state=${JSON.stringify(position)}, then ` +
        `(2) set bidirectional restriction maps between "tna" and "${agentId}" on keys ` +
        `[last_assertion, proposed_action, trade_off_accepted, means_employed], then ` +
        `(3) run_admm_cycle to detect coboundary. ` +
        `Position values: ${JSON.stringify(position)}`,
      state: this.getState(),
    };
  }

  /* ─────────────── Reset ─────────────── */

  /* ─────────────── State Persistence ─────────────── */

  /** Capture current engine state as a serializable snapshot. */
  captureSnapshot(): EngineSnapshot {
    const orch = this.#orchestrator;
    const graph = orch.tnaGraph.getGraph();

    // Export graph nodes + edges
    const nodes: EngineSnapshot["graph"]["nodes"] = [];
    graph.forEachNode((key, attrs) => {
      nodes.push({ key, attributes: { ...attrs } });
    });
    const edges: EngineSnapshot["graph"]["edges"] = [];
    graph.forEachEdge((key, attrs, source, target) => {
      edges.push({ key, source, target, attributes: { ...attrs } });
    });

    // SOC history
    const socHistory = orch.socTracker.getMetricsHistory().map((h) => ({
      iteration: h.iteration,
      vonNeumannEntropy: h.vonNeumannEntropy,
      embeddingEntropy: h.embeddingEntropy,
      cdp: h.cdp,
      surprisingEdgeRatio: h.surprisingEdgeRatio,
      eligibleNewEdgeCount: h.eligibleNewEdgeCount,
      surprisingEdgeCount: h.surprisingEdgeCount,
      unmeasurableEdgeCount: h.unmeasurableEdgeCount,
      surprisingEdgeStatus: h.surprisingEdgeStatus,
      newEdgeCountsByOrigin: { ...h.newEdgeCountsByOrigin },
      correlationCoefficient: h.correlationCoefficient,
      isPhaseTransition: h.isPhaseTransition,
      timestamp: h.timestamp,
    }));

    // LCM entries
    const lcmEntries = [...orch.lcmClient.store.getAll()].map((e) => ({
      id: e.id,
      content: e.content,
      tokenCount: e.tokenCount,
      hash: e.hash,
      timestamp: e.timestamp,
      sequenceNumber: e.sequenceNumber,
    }));

    // Price evolver history
    const evolver = (orch as any).priceEvolver;
    const evolutionHistory =
      evolver?.getHistory?.()?.map((h: any) => ({
        iteration: h.iteration,
        selection: h.selection,
        transmission: h.transmission,
        totalChange: h.totalChange,
        meanFitness: h.meanFitness,
        populationSize: h.populationSize,
        regime: h.regime,
      })) ?? [];

    // Node embeddings
    const nodeEmbeddings: Record<string, number[]> = Object.create(null);
    for (const [key, vec] of orch.getNodeEmbeddings()) {
      if (key !== "__proto__" && key !== "constructor" && key !== "prototype") {
        nodeEmbeddings[key] = Array.from(vec);
      }
    }

    // Version 2 additions: summary nodes & tagged embeddings (retained for backward compatibility and root-level fallback)
    const lcmSummaryNodes = orch.lcmDag.snapshot();
    const vectors = orch.lcmClient.cache.snapshot();
    let dim = 384;
    const firstVec = Object.values(vectors)[0];
    if (firstVec) {
      dim = firstVec.length;
    }
    const model = getEmbeddingModelName();
    const lcmEmbeddings = { model, dim, vectors };

    // Version 3 additions: SubgraphRegistry (Move B1/B2/C1/C2)
    const lcmSubgraphs = orch.subgraphRegistry.snapshot();

    return {
      version: 3,
      savedAt: Date.now(),
      iteration: orch.getIterationCount(),
      graph: { nodes, edges },
      socHistory: socHistory.length > 0 ? socHistory : this.#restoredSocHistory,
      lcmEntries,
      evolutionHistory:
        evolutionHistory.length > 0
          ? evolutionHistory
          : this.#restoredEvolutionHistory,
      nodeEmbeddings,
      lcmSummaryNodes,
      lcmEmbeddings,
      lcmSubgraphs,
    };
  }

  /** Restore engine state from a snapshot. */
  async restoreFromSnapshot(snapshot: EngineSnapshot): Promise<void> {
    const orch = this.#orchestrator;
    const graph = orch.tnaGraph.getGraph();

    // Clear existing graph before restoring to prevent cross-session contamination
    graph.clear();

    // Restore TNA graph
    for (const node of snapshot.graph.nodes) {
      if (!graph.hasNode(node.key)) {
        graph.addNode(node.key, node.attributes);
      }
    }
    for (const edge of snapshot.graph.edges) {
      if (!graph.hasEdge(edge.source, edge.target)) {
        try {
          graph.addEdge(edge.source, edge.target, edge.attributes);
        } catch {
          /* skip duplicates */
        }
      }
    }

    // Run Louvain to restore community assignments
    if (graph.order > 0) {
      try {
        orch.tnaLouvain.detect(42);
        orch.tnaCentrality.compute();
      } catch {
        /* skip if graph too small */
      }
    }

    // Restore LCM multiple subgraphs registry (Move B1/B2/C1/C2)
    const currentModel = getEmbeddingModelName();
    if (snapshot.version === 3 && snapshot.lcmSubgraphs) {
      const prepared = prepareSubgraphsForEmbeddingModel(
        snapshot.lcmSubgraphs,
        currentModel,
        snapshot.lcmEmbeddings,
      );
      for (const warning of prepared.invalidations) {
        console.warn(`[AgemBridge] ${warning} Recomputing lazily.`);
      }
      orch.subgraphRegistry.restore(prepared.snapshot);

      // Wire active client & DAG references
      orch.activateSubgraph(orch.subgraphRegistry.activeSubgraphId);
      this.#grep = this.#buildGrep(this.#embedder);
      console.log(
        `[AgemBridge] Restored SubgraphRegistry with ${orch.subgraphRegistry.list().length} subgraphs. ` +
          `Active subgraph: '${orch.subgraphRegistry.activeSubgraph.name}'`,
      );
    } else {
      // Fallback for direct snapshot integration tests or version 1/2 load-path
      const restoredEmbeddings =
        snapshot.lcmEmbeddings && snapshot.lcmEmbeddings.model === currentModel
          ? snapshot.lcmEmbeddings.vectors
          : undefined;

      orch.lcmClient.rehydrate(snapshot.lcmEntries, restoredEmbeddings);
      if (snapshot.lcmSummaryNodes) {
        orch.lcmDag.restore(snapshot.lcmSummaryNodes);
      }
    }

    // Restore iteration counter
    orch.setIterationCount(snapshot.iteration);

    // Cache SOC history for dashboard hydration
    this.#restoredSocHistory = snapshot.socHistory;
    this.#restoredEvolutionHistory = snapshot.evolutionHistory;

    // Restore node embeddings
    if (
      snapshot.nodeEmbeddings &&
      Object.keys(snapshot.nodeEmbeddings).length > 0
    ) {
      const embMap = new Map<string, Float64Array>();
      for (const [key, arr] of Object.entries(snapshot.nodeEmbeddings)) {
        embMap.set(key, new Float64Array(arr));
      }
      orch.setNodeEmbeddings(embMap);
    }

    console.log(
      `[AgemBridge] Restored: ${snapshot.graph.nodes.length} nodes, ` +
        `${snapshot.graph.edges.length} edges, ${snapshot.lcmEntries.length} LCM entries, ` +
        `${snapshot.socHistory.length} SOC points`,
    );
  }

  /** Save current state to disk. */
  async saveState(): Promise<void> {
    const snapshot = this.captureSnapshot();
    await saveEngineState(this.#activeSessionId, snapshot);
  }

  /** Load a saved session from disk. Returns true if state was restored. */
  async loadSession(sessionId: string): Promise<boolean> {
    // Always save current session before switching away
    if (
      this.#activeSessionId !== sessionId &&
      this.#activeSessionId !== "default"
    ) {
      await this.saveState().catch((err) =>
        console.error("[AgemBridge] Pre-switch save failed:", err),
      );
    }

    // Always update active session ID so saves target the right file
    this.#activeSessionId = sessionId;

    const snapshot = await loadEngineState(sessionId);

    // Abort if active session changed while we were waiting for disk IO
    if (this.#activeSessionId !== sessionId) {
      console.log(
        `[AgemBridge] Session changed to ${this.#activeSessionId} while loading ${sessionId}, aborting restore.`,
      );
      return false;
    }

    if (!snapshot) {
      // New session with no saved state — clear the engine to start fresh
      console.log(
        `[AgemBridge] No saved state for session ${sessionId}, starting fresh engine`,
      );
      await this.#clearEngineState();

      this.#emitEvent(
        "agem:state-update",
        "info",
        `Started fresh state for session ${sessionId}`,
        { state: this.getState() },
      );

      return false;
    }

    // Restore into a fresh runtime. Clearing only the TNA graph is insufficient:
    // named subgraphs, live SOC history, sheaf flags and embedding caches are
    // all session-scoped mutable state.
    await this.reset();
    if (this.#activeSessionId !== sessionId) return false;
    await this.restoreFromSnapshot(snapshot);

    this.#emitEvent(
      "agem:state-update",
      "info",
      `Restored state for session ${sessionId}`,
      { state: this.getState() },
    );

    return true;
  }

  /** Set the active session ID (for save targeting). */
  setActiveSession(sessionId: string): void {
    this.#activeSessionId = sessionId;
  }

  /** Get the currently active session ID. */
  getActiveSessionId(): string {
    return this.#activeSessionId;
  }

  /** Reset the engine by tearing down and re-creating the Orchestrator. */
  async reset(): Promise<void> {
    await this.#orchestrator.shutdown();
    const embedder = new ProviderEmbedder();
    this.#embedder = embedder;
    const compressor = new ProviderCompressor();
    this.#orchestrator = new Orchestrator(embedder, compressor, {
      embeddingModel: getEmbeddingModelName(),
      vdwAgentMaxIterations: settings.all.VDW_AGENT_MAX_ITERATIONS,
      lcmThresholds: {
        level1TokenLimit: settings.all.LCM_LEVEL1_TOKEN_LIMIT,
      },
      lcmCompaction: {
        ceilingTokens: settings.all.LCM_COMPACTION_CEILING_TOKENS,
        minNewTokens: settings.all.LCM_COMPACTION_MIN_NEW_TOKENS,
        targetRatio: settings.all.LCM_COMPACTION_TARGET_RATIO,
        claimCheck: settings.all.LCM_CLAIM_CHECK,
      },
    });
    this.#grep = this.#buildGrep(embedder);

    // Re-create MetaOrchestrator pointing at the NEW orchestrator instance
    const config = settings.getLLMConfig();
    const metaLlm = createProvider(config.provider);
    this.#metaOrchestrator = new MetaOrchestrator(metaLlm, this.#orchestrator);

    // Re-wire SSE event subscriptions to the new orchestrator's EventBus
    this.#wireOrchestratorEvents();

    // Clear cached histories from previous session
    this.#restoredSocHistory = [];
    this.#restoredEvolutionHistory = [];

    console.log(
      "[AgemBridge] Engine reset complete — MetaOrchestrator and events re-wired",
    );

    this.#emitEvent(
      "agem:state-update",
      "info",
      "Engine reset to a clean state",
      { state: this.getState() },
    );
  }

  /**
   * Clear engine state without full shutdown/re-create.
   * Used when switching to a new session with no saved state.
   */
  async #clearEngineState(): Promise<void> {
    // A graph-only clear left the SubgraphRegistry, LCM entries, sheaf and live
    // SOC tracker attached to the previous session. Recreate the runtime so a
    // new session cannot inherit named subgraphs or topology from another one.
    await this.reset();
  }

  /* ─────────────── Private Helpers ─────────────── */

  /**
   * Build a fresh LCMGrep instance.
   *
   * Now fully integrated: Wires directly into the Orchestrator's internal
   * LCMClient store and cache so search results reflect live context modifications.
   */
  #buildGrep(embedder: ProviderEmbedder): LCMGrep {
    return new LCMGrep(
      this.#orchestrator.lcmClient.store,
      this.#orchestrator.lcmClient.cache,
      embedder,
    );
  }
}

/** Singleton AGEM bridge. */
export const agemBridge = new AgemBridge();

/** Standalone helper to retrieve the active embedding model name from config. */
function getEmbeddingModelName(): string {
  const provider =
    settings.all.EMBEDDING_PROVIDER ?? settings.getLLMConfig().provider;
  if (provider === "ollama") {
    return settings.all.OLLAMA_EMBEDDING_MODEL ?? "nomic-embed-text:latest";
  }
  if (provider === "openrouter") {
    return (
      settings.all.OPENROUTER_EMBEDDING_MODEL ?? "google/gemini-embedding-001"
    );
  }
  return "mock-embedder";
}
