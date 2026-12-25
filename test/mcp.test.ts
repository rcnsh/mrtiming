import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { ServiceDay } from "../src/journey.ts";
import { createMcpServer, type TimetableSource } from "../src/mcp.ts";
import { buildNetwork } from "../src/network.ts";
import { DATE_WEEKDAY, fixtureFeed, fixtureWalks } from "./fixture.ts";

async function connect(changes: Partial<TimetableSource> = {}) {
  const feed = fixtureFeed();
  const net = buildNetwork(feed, fixtureWalks);
  const source: TimetableSource = {
    network: async () => ({ net }),
    day: async (date) => new ServiceDay(feed, net, date),
    ...changes,
  };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(source, "0.0.0").connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

describe("MCP server", () => {
  it("answers arrive_by with when to leave", async () => {
    const client = await connect();
    const res = await client.callTool({ name: "journey_time", arguments: { from: "xen", to: "BB2", arrive_by: "08:30", early_minutes: 5, date: DATE_WEEKDAY } });
    expect(res.isError).toBeFalsy();
    expect((res.content as { text: string }[])[0]!.text).toContain("to be there by 08:25 (5 min early) nine times in ten");
    expect(res.structuredContent).toMatchObject({ arriveBy: { by: "08:30", earlyMinutes: 5 } });
    const both = await client.callTool({ name: "journey_time", arguments: { from: "xen", to: "BB2", at: "08:00", arrive_by: "08:30", date: DATE_WEEKDAY } });
    expect(both.isError).toBe(true);
    expect((both.content as { text: string }[])[0]!.text).toContain("give at or arrive_by, not both");
  });

  it("declares the mrtiming mark as its icon", async () => {
    const client = await connect();
    const icon = client.getServerVersion()?.icons?.[0];
    expect(icon?.mimeType).toBe("image/svg+xml");
    expect(atob(icon!.src.split(",")[1]!)).toBe(readFileSync(new URL("../assets/icon.svg", import.meta.url), "utf8").trim());
  });

  it("lists its read-only tools", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["find_station", "journey_time"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
  });

  it("answers journey_time with text and structured minutes", async () => {
    const client = await connect();
    const res = await client.callTool({ name: "journey_time", arguments: { from: "xen", to: "BB2", at: "08:00", date: DATE_WEEKDAY } });
    expect(res.isError).toBeFalsy();
    expect((res.content as { text: string }[])[0]!.text).toMatch(/^Xen → Wex +Mon 7 Dec · 08:00\n\n\d+ min/);
    expect(res.structuredContent).toMatchObject({
      from: { id: "xen" },
      to: { id: "wex" },
      at: "08:00",
      route: [{ kind: "ride", line: "AA" }, { kind: "transfer", walkMinutes: 2 }, { kind: "ride", line: "BB" }],
    });
  });

  it("returns readable tool errors", async () => {
    const client = await connect();
    const ambiguous = await client.callTool({ name: "journey_time", arguments: { from: "e", to: "zed", date: DATE_WEEKDAY } });
    expect(ambiguous.isError).toBe(true);
    expect((ambiguous.content as { text: string }[])[0]!.text).toMatch(/matches several stations/);
    const closed = await client.callTool({ name: "journey_time", arguments: { from: "xen", to: "zed", at: "12:00", date: DATE_WEEKDAY } });
    expect((closed.content as { text: string }[])[0]!.text).toMatch(/outside service hours/);
  });

  it("takes stations from the same feed as the day's trains", async () => {
    // As when a refresh lands between two reads: network() is a feed behind.
    const client = await connect({ network: async () => ({ net: buildNetwork({ ...fixtureFeed(), trips: [] }, fixtureWalks) }) });
    const res = await client.callTool({ name: "journey_time", arguments: { from: "xen", to: "zed", at: "08:00", date: DATE_WEEKDAY } });
    expect(res.isError).toBeFalsy();
  });

  it("reads today's date and the time now at one moment", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-07T23:59:59+08:00") });
    const feed = fixtureFeed();
    const net = buildNetwork(feed, fixtureWalks);
    const client = await connect({
      day: async (date) => {
        vi.setSystemTime(new Date("2026-12-08T00:00:01+08:00"));
        return new ServiceDay(feed, net, date);
      },
    });
    const res = await client.callTool({ name: "journey_time", arguments: { from: "xen", to: "zed" } });
    vi.useRealTimers();
    expect(res.structuredContent).toMatchObject({ date: "2026-12-07", at: "23:59" });
  });

  it("finds stations, listing candidates when ambiguous", async () => {
    const client = await connect();
    const one = await client.callTool({ name: "find_station", arguments: { query: "yew" } });
    expect(one.structuredContent).toEqual({
      stations: [{ id: "yew", name: "Yew", codes: ["AA2", "BB1"], lines: ["AA (Alpha Line)", "BB (Beta Line)"] }],
    });
    const many = await client.callTool({ name: "find_station", arguments: { query: "e" } });
    expect((many.structuredContent as { stations: unknown[] }).stations.length).toBeGreaterThan(1);
  });
});

describe("answer JSON", () => {
  it("carries caveats as notes, since some clients show the model only the JSON", async () => {
    const client = await connect();
    const res = await client.callTool({ name: "journey_time", arguments: { from: "xen", to: "zed", at: "08:00", date: "2027-03-01" } });
    const notes = (res.structuredContent as { notes: string[] }).notes;
    expect(notes.some((n) => n.includes("uses the timetable for 2026-12-28"))).toBe(true);
    expect(notes.some((n) => n.includes("estimated from platform positions"))).toBe(true);
    expect(notes.at(-1)).toBe("Timetable estimate, not live train positions.");
  });
});
