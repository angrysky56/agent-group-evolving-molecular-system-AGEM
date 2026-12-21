import { describe, expect, it } from "vitest";
import { parseContradictions } from "./provider-compressor.js";

describe("parseContradictions", () => {
  it("returns the contradicted items as zero-based indexes", () => {
    const raw = `[{"item":1,"verdict":"ok"},{"item":2,"verdict":"contradicts"}]`;
    expect(parseContradictions(raw, 2)).toEqual([1]);
  });

  it("does not treat a partial or malformed answer as a pass", () => {
    expect(parseContradictions(`[{"item":1,"verdict":"ok"}]`, 2)).toBeNull();
    expect(parseContradictions(`[{"item":1,"verdict":"maybe"}]`, 1)).toBeNull();
    expect(parseContradictions("All claims look fine.", 1)).toBeNull();
  });
});
