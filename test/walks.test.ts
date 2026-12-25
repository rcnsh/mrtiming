import { describe, expect, it } from "vitest";
import { accessWalkSec, defaultWalkModel as m, distanceM, platformLevel, transferWalkSec, walkSigma } from "../src/walks.ts";

// 0.0009 degrees of latitude is about 100 m.
const at = (dLat: number, level: number, parent = "P") => ({ lat: 1.3 + dLat, lon: 103.8, level, parent });

describe("platformLevel", () => {
  it("puts town-centre NS/EW underground and the rest elevated", () => {
    expect(platformLevel("NS17", "NS")).toBe(10);
    expect(platformLevel("NS18", "NS")).toBe(-15);
    expect(platformLevel("NS28", "NS")).toBe(-15);
    expect(platformLevel("EW10", "EW")).toBe(10);
    expect(platformLevel("EW11", "EW")).toBe(-15);
    expect(platformLevel("EW17", "EW")).toBe(-15);
    expect(platformLevel("EW18", "EW")).toBe(10);
    expect(platformLevel("CG2", "CG")).toBe(-10);
    expect(platformLevel("CG", "CG")).toBe(10);
    expect(platformLevel("DT1", "DT")).toBe(-25);
    expect(platformLevel("TE17", "TE")).toBe(-30);
    expect(platformLevel("STC", "SK")).toBe(10);
  });
});

describe("distanceM", () => {
  it("measures east to west as well as north to south", () => {
    expect(distanceM({ lat: 1.3, lon: 103.8 }, { lat: 1.3009, lon: 103.8 })).toBeCloseTo(100.08, 1);
    expect(distanceM({ lat: 1.3, lon: 103.8 }, { lat: 1.3, lon: 103.8009 })).toBeCloseTo(100.05, 1);
  });
});

describe("transferWalkSec", () => {
  it("prices a change across one platform as the cross-platform time", () => {
    expect(transferWalkSec(at(0, -15), at(0, -15), m)).toBe(m.crossPlatformSec);
  });

  it("adds distance and the climb through a shared concourse", () => {
    const d = 100.08;
    // Both underground: up 17 m to the concourse at -8 and down 17 m again.
    expect(transferWalkSec(at(0, -25), at(0.0009, -25), m)).toBe(
      Math.round(m.changeOverheadSec + (d * m.detour) / m.speedMps + 34 * m.verticalSecPerMetre),
    );
  });

  it("goes via street level between elevated and underground platforms", () => {
    expect(transferWalkSec(at(0, 10), at(0, -25), m)).toBe(Math.round(m.changeOverheadSec + 35 * m.verticalSecPerMetre));
  });

  it("never treats separate parent stations as cross-platform", () => {
    expect(transferWalkSec(at(0, 10, "A"), at(0, 10, "B"), m)).toBeGreaterThan(m.crossPlatformSec);
  });
});

describe("accessWalkSec", () => {
  it("walks from the nearest entrance and climbs to the platform", () => {
    const p = at(0, -15);
    const near = { lat: 1.3 + 0.00045, lon: 103.8 };
    const far = { lat: 1.3 + 0.0027, lon: 103.8 };
    const d = 50.04;
    expect(accessWalkSec(p, [far, near], m)).toBe(Math.round(m.accessOverheadSec + (d * m.detour) / m.speedMps + 15 * m.verticalSecPerMetre));
    expect(accessWalkSec(at(0, 0), [], m)).toBe(m.accessOverheadSec);
  });
});

describe("walkSigma", () => {
  it("grows with the walk and is zero for no walk", () => {
    expect(walkSigma(0, m)).toBe(0);
    expect(walkSigma(100, m)).toBeCloseTo(m.uncertainty.relative * 100 + m.uncertainty.floorSec);
  });
});
