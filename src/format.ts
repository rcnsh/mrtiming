import { formatClock, type RouteLeg, type RouteOption, type TypicalJourney } from "./journey.ts";

const min = (sec: number) => Math.round(sec / 60);

/** Plain-text answer: headline, route, timetable estimate and caveats. */
export function format(j: TypicalJourney): string {
  const d = j.durationSec;
  const lines = [
    `${j.from.name} -> ${j.to.name}, ${dayLabel(j.date)} ${formatClock(j.at)}: ${min(d.median)} min (${min(d.p10)}-${min(d.p90)})`,
  ];
  lines.push(...routeLines(j.route));
  const e = j.timetableEstimate;
  if (e) lines.push(`Timetable estimate: leave ${formatClock(e.leaveAt)}, board ${formatClock(e.boardAt)}, arrive about ${formatClock(e.arriveAt)}`);
  for (const alt of j.alternatives) {
    const d = alt.durationSec;
    lines.push(`Alternative, ${changesLabel(alt.changes)}: ${min(d.median)} min (${min(d.p10)}-${min(d.p90)})`);
    lines.push(...routeLines(alt.route));
  }
  for (const note of notes(j)) lines.push(`Note: ${note}`);
  return lines.join("\n");
}

function routeLines(route: RouteLeg[]): string[] {
  return route.map((leg) =>
    leg.kind === "ride"
      ? `  ${leg.line}  ${leg.from.name} (${leg.from.code}) -> ${leg.to.name} (${leg.to.code}), ${leg.stops} stop${leg.stops === 1 ? "" : "s"}, ${min(leg.rideSec)} min, ${direction(leg.towards)}`
      : leg.walkSec === 0
        ? `  change train at ${leg.at.name}, same platform`
        : `  change at ${leg.at.name}: ${leg.fromLine} -> ${leg.toLine}, ~${min(leg.walkSec)} min walk`,
  );
}

function changesLabel(n: number): string {
  return n === 0 ? "no changes" : n === 1 ? "1 change" : `${n} changes`;
}

/**
 * The trip's headsign as a phrase. Loop services name a direction or a loop
 * rather than a terminal: the Circle line's "Clockwise", the LRT's "Punggol
 * East Loop (Inner)" and "Choa Chu Kang Service A".
 */
export function direction(headsign: string): string {
  if (/^(anti)?clockwise$/i.test(headsign)) return headsign.toLowerCase();
  if (/\b(loop|service)\b/i.test(headsign)) return headsign;
  return `towards ${headsign}`;
}

/**
 * Caveats as sentences. Some MCP clients hand the model only the JSON, so
 * these travel in it too rather than living only in the text answer.
 */
export function notes(j: TypicalJourney): string[] {
  const out: string[] = [];
  const close = j.alternatives.find((a) => a.durationSec.median - j.durationSec.median <= 120);
  if (close) {
    out.push(`An alternative with ${changesLabel(close.changes)} is within ${Math.max(1, min(close.durationSec.median - j.durationSec.median))} min of the fastest route; either is reasonable.`);
  }
  if (j.samples.served < j.samples.total) {
    out.push(`No train for ${j.samples.total - j.samples.served} of ${j.samples.total} sampled start times; this is near the start or end of service.`);
  }
  if (j.stale) {
    out.push(`The date is past the last day of LTA's timetable and no newer one is published, so this uses the timetable for ${j.timetableDate}.`);
  }
  out.push("Walks inside stations are estimated from platform positions and depths, not measured; the range allows for that.");
  out.push("Timetable estimate, not live train positions.");
  return out;
}

function dayLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-SG", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

/**
 * The answer as plain JSON for agents and the HTTP API: whole minutes and
 * `HH:MM` clock times instead of the library's seconds after midnight.
 */
function routeJson(route: RouteLeg[]) {
  return route.map((leg) =>
    leg.kind === "ride"
      ? { kind: leg.kind, line: leg.line, direction: direction(leg.towards), from: leg.from, to: leg.to, stops: leg.stops, minutes: min(leg.rideSec) }
      : { kind: leg.kind, at: leg.at, fromLine: leg.fromLine, toLine: leg.toLine, walkMinutes: min(leg.walkSec) },
  );
}

const minutes = (d: RouteOption["durationSec"]) => ({ median: min(d.median), p10: min(d.p10), p90: min(d.p90) });

export function toJson(j: TypicalJourney) {
  const e = j.timetableEstimate;
  return {
    from: j.from,
    to: j.to,
    date: j.date,
    at: formatClock(j.at),
    minutes: minutes(j.durationSec),
    route: routeJson(j.route),
    changes: j.changes,
    routeShare: Math.round(j.routeShare * 100) / 100,
    alternatives: j.alternatives.map((a) => ({
      minutes: minutes(a.durationSec),
      route: routeJson(a.route),
      changes: a.changes,
      routeShare: Math.round(a.routeShare * 100) / 100,
    })),
    timetableEstimate: e ? { leaveAt: formatClock(e.leaveAt), boardAt: formatClock(e.boardAt), arriveAt: formatClock(e.arriveAt) } : null,
    samples: j.samples,
    stale: j.stale,
    timetableDate: j.timetableDate,
    notes: notes(j),
  };
}
