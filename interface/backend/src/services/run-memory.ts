/** Production composition root for automatic cross-run finding memory. */

import { ProviderEmbedder } from "./provider-embedder.js";
import { FindingStore } from "./finding-store.js";
import { TypeDBFindingGraph } from "./typedb-findings.js";
import {
  FindingNarrativeDensifier,
  ProviderNarrativeCompletion,
} from "./finding-narrative.js";

const embedder = new ProviderEmbedder();

export const findingStore = new FindingStore(embedder, {
  embeddingModel: () => embedder.modelId,
  graph: new TypeDBFindingGraph(),
});

export const findingNarrativeDensifier = new FindingNarrativeDensifier(
  new ProviderNarrativeCompletion(),
);
