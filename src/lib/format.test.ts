import { describe, expect, it } from "vitest";
import { tokenAmount } from "./format";

describe("tokenAmount", () => {
  it("never shows exponent form", () => {
    expect(tokenAmount(12258.8)).toBe("12,260");
    expect(tokenAmount(41.9519)).toBe("41.95");
    expect(tokenAmount(0.678728)).toBe("0.6787");
    expect(tokenAmount(0.0000752, 3)).toBe("0.0000752");
    expect(tokenAmount(1.5e9)).toBe("1,500,000,000");
  });
});
