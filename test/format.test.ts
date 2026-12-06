import { describe, expect, it } from "vitest";
import { direction } from "../src/format.ts";

describe("direction", () => {
  it("phrases terminals, loop directions and LRT loops", () => {
    expect(direction("Pasir Ris")).toBe("towards Pasir Ris");
    expect(direction("Anticlockwise")).toBe("anticlockwise");
    expect(direction("Clockwise")).toBe("clockwise");
    expect(direction("Punggol East Loop (Inner)")).toBe("Punggol East Loop (Inner)");
    expect(direction("Choa Chu Kang Service A")).toBe("Choa Chu Kang Service A");
  });
});
