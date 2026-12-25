import { addDays } from "./calendar.ts";
import { formatClock, type RouteLeg, type RouteOption, type TypicalJourney } from "./journey.ts";

const min = (sec: number) => Math.round(sec / 60);

/**
 * How much colour the terminal takes: none (a pipe, `NO_COLOR`, an MCP
 * client), the basic terminal colours (each line gets the one nearest its
 * hue), or 24-bit, which shows each line in its own colour from the feed.
 */
export type ColorLevel = "none" | "basic" | "truecolor";

export interface FormatOptions {
  color?: ColorLevel;
  /** Line colours by short name (`EW`), from the feed's routes. Without them lines get no colour. */
  lines?: ReadonlyMap<string, { color: string; textColor: string }>;
}

/**
 * The answer as text: the time and range, the next timetabled run as a
 * timeline of stations with clock times, any alternatives on a line each,
 * and the caveats. Plain text unless `color` says the terminal takes colour.
 */
export function format(j: TypicalJourney, opts: FormatOptions = {}): string {
  const st = styler(opts);
  const d = j.durationSec;
  const out: string[] = [];

  const by = j.arriveBy;
  const title = `${j.from.name} → ${j.to.name}`;
  const when = `${dayLabel(j.date)} · ${by ? `by ${formatClock(by.by)}` : formatClock(j.at)}`;
  out.push(st.bold(title) + " ".repeat(Math.max(4, 58 - title.length - when.length)) + st.dim(when), "");

  const range = min(d.p10) === min(d.p90) ? "" : `usually ${min(d.p10)}–${min(d.p90)} · `;
  if (by) {
    const target = by.by - by.earlySec;
    const early = by.earlySec ? ` (${min(by.earlySec)} min early)` : "";
    out.push(`${st.bold(`Leave by ${clockOn(j.date, by.leaveBy)}`)}  ${st.dim(`to be there by ${clockOn(j.date, target)}${early} nine times in ten`)}`);
    // At the edge of service the leave-by time follows the timetabled run, so its time is the one to show.
    const e = j.timetableEstimate;
    const edge = by.fromTimetable && e;
    const time = edge ? `${min(e.arriveAt - e.leaveAt)} min on the timetabled run · ` : `${min(d.median)} min, ${range}`;
    out.push(st.dim(`${time}${changesLabel(j.changes)} · cutting it fine: leave ${clockOn(j.date, by.leaveTypical)}`), "");
  } else {
    out.push(`${st.bold(`${min(d.median)} min`)}  ${st.dim(range + changesLabel(j.changes))}`, "");
  }

  out.push(...timeline(j, st), "");

  const e = j.timetableEstimate;
  if (e) {
    const run = by ? "Latest timetabled run: leave the entrance at" : "Leave the entrance at";
    out.push(st.dim(`${run} ${clockOn(j.date, e.leaveAt)}, out at street level about ${formatClock(e.arriveAt)}`), "");
  }

  j.alternatives.forEach((alt, i) => {
    const d = alt.durationSec;
    const rides = alt.route.flatMap((leg) => (leg.kind === "ride" ? [st.badge(leg.line)] : [st.dim(leg.at.name)]));
    const leave = alt.leaveBy === undefined ? "" : `${st.bold(`leave by ${clockOn(j.date, alt.leaveBy)}`)}${st.dim(",")} `;
    out.push(
      `${st.dim(i === 0 ? "Also  " : "      ")}${leave}${st.bold(`${min(d.median)} min`)} ${st.dim(`(${min(d.p10)}–${min(d.p90)}) · ${changesLabel(alt.changes)}`)}  ${rides.join(" ")}`,
    );
  });
  if (j.alternatives.length) out.push("");

  for (const w of warnings(j)) out.push(st.warn(w));
  out.push(st.faint("Walk times are estimates · timetable, not live trains"));
  return out.join("\n");
}

/**
 * Stations down the page with the line ridden between them. Clock times come
 * from the timetable estimate's run (the next one, or for arrive-by the latest
 * that arrives in time): boarding at the origin and each change, and
 * arriving on the platform at the destination.
 */
function timeline(j: TypicalJourney, st: Styler): string[] {
  const rides = j.route.filter((l): l is Extract<RouteLeg, { kind: "ride" }> => l.kind === "ride");
  const times = j.timetableEstimate?.rides;
  // Each station with its platform codes: arriving and leaving at a change.
  const stations = rides.map((leg, r) => ({
    name: leg.from.name,
    codes: r === 0 ? leg.from.code : `${rides[r - 1]!.to.code} → ${leg.from.code}`,
  }));
  stations.push({ name: rides.at(-1)!.to.name, codes: rides.at(-1)!.to.code });
  const width = Math.max(...stations.map((s) => s.name.length + 1 + s.codes.length));
  const station = (s: { name: string; codes: string }, after = "") =>
    after ? `${st.bold(s.name)} ${st.dim(s.codes)}${" ".repeat(width + 4 - s.name.length - 1 - s.codes.length)}${after}` : `${st.bold(s.name)} ${st.dim(s.codes)}`;
  const clock = (sec: number | undefined) => (sec === undefined ? "       " : st.time(formatClock(sec)) + "  ");
  const out: string[] = [];
  j.route.forEach((leg, i) => {
    if (leg.kind === "transfer") return;
    const r = rides.indexOf(leg);
    const before = j.route[i - 1];
    const change =
      before?.kind === "transfer" ? st.dim(before.walkSec === 0 ? "same platform" : `walk ~${Math.max(1, min(before.walkSec))} min`) : "";
    out.push(`  ${clock(times?.[r]?.boardAt)}${st.line(leg.line, "●")} ${station(stations[r]!, change)}`);
    const t = times?.[r];
    const n = t?.stops ?? leg.stops;
    const stops = `${n} stop${n === 1 ? "" : "s"}`;
    // With clock times shown, the ride time is the gap between them (clocks drop
    // the seconds), so the two always agree.
    const rideMin = t ? Math.floor(t.alightAt / 60) - Math.floor(t.boardAt / 60) : min(leg.rideSec);
    out.push(`         ${st.line(leg.line, "┃")}  ${st.badge(leg.line)} ${st.dim(`${direction(t?.towards ?? leg.towards)} · ${stops} · ${rideMin} min`)}`);
  });
  const last = rides.at(-1)!;
  out.push(`  ${clock(times?.at(-1)?.alightAt)}${st.line(last.line, "●")} ${station(stations.at(-1)!)}`);
  return out;
}

/** Caveats that change what to do, shown in full; the standing ones are the footer. */
function warnings(j: TypicalJourney): string[] {
  const out: string[] = [];
  const close = closeAlternative(j);
  if (close) out.push(close);
  if (j.samples.served < j.samples.total) {
    out.push(`No train for ${j.samples.total - j.samples.served} of ${j.samples.total} sampled start times; this is near the start or end of service.`);
  }
  if (j.stale) {
    const standIn = j.timetableDate === j.date ? "" : `, so this uses the timetable for ${j.timetableDate}`;
    out.push(`The date is past the end of the LTA timetable this copy has${standIn}.`);
  }
  return out;
}

interface Styler {
  bold(s: string): string;
  dim(s: string): string;
  faint(s: string): string;
  time(s: string): string;
  warn(s: string): string;
  /** Text in the line's colour. */
  line(line: string, s: string): string;
  /** The line's code on its colour, ` EW `, padded the same without colour. */
  badge(line: string): string;
}

const sgr = (open: string, close: string) => (s: string) => `\x1b[${open}m${s}\x1b[${close}m`;

function styler({ color = "none", lines }: FormatOptions): Styler {
  if (color === "none") {
    const id = (s: string) => s;
    return { bold: id, dim: id, faint: id, time: id, warn: id, line: (_l, s) => s, badge: (l) => ` ${l} ` };
  }
  const rgb = (hex: string) => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
  const basic = (hex: string, base: number) => {
    const i = nearestAnsi(rgb(hex));
    return String(i < 8 ? base + i : base + 60 + i - 8);
  };
  const fg = (hex: string) => (color === "truecolor" ? `38;2;${rgb(hex).join(";")}` : basic(hex, 30));
  // A line drawn in basic black would vanish on a dark terminal; badge text may be black.
  const lineFg = (hex: string) => (fg(hex) === "30" ? "90" : fg(hex));
  const bg = (hex: string) => (color === "truecolor" ? `48;2;${rgb(hex).join(";")}` : basic(hex, 40));
  const colours = (line: string) => {
    const c = lines?.get(line);
    return c && /^[0-9a-f]{6}$/i.test(c.color) ? { color: c.color, text: /^[0-9a-f]{6}$/i.test(c.textColor) ? c.textColor : "ffffff" } : undefined;
  };
  return {
    bold: sgr("1", "22"),
    dim: sgr("2", "22"),
    faint: sgr("2;3", "23;22"),
    time: sgr("1;33", "39;22"),
    warn: sgr("33", "39"),
    line: (line, s) => {
      const c = colours(line);
      return c ? sgr(`1;${lineFg(c.color)}`, "39;22")(s) : s;
    },
    badge: (line) => {
      const c = colours(line);
      return c ? sgr(`1;${bg(c.color)};${fg(c.text)}`, "39;49;22")(` ${line} `) : sgr("1;7", "27;22")(` ${line} `);
    },
  };
}

/**
 * The basic terminal colour nearest in hue, as its index: 1 red, 2 green,
 * 3 yellow, 4 blue, 5 magenta, 6 cyan; greys are 0 black, 8 bright black or
 * 15 bright white by lightness. Hue, not
 * RGB distance, because terminal palettes differ and a muted line colour like
 * the North East line's purple is closer to grey than to any basic magenta.
 */
function nearestAnsi([r, g, b]: [number, number, number]): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 60) return 0;
  if ((max - min) / max < 0.25) return max > 170 ? 15 : 8;
  const d = max - min;
  const h = (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60;
  if (h < 20 || h >= 330) return 1;
  if (h < 70) return 3;
  if (h < 165) return 2;
  if (h < 200) return 6;
  if (h < 260) return 4;
  return 5;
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
  const out = warnings(j);
  const e = j.timetableEstimate;
  // The clock times in the JSON carry no day.
  const leaving = [j.arriveBy?.leaveBy, j.arriveBy?.leaveTypical, e?.leaveAt, ...j.alternatives.map((a) => a.leaveBy)];
  if (leaving.some((t) => t !== undefined && t < 0)) out.push(`Times before midnight are on the evening before, ${dayLabel(addDays(j.date, -1))}.`);
  if (j.arriveBy?.fromTimetable && e) {
    out.push(`The leave-by time follows the timetabled run, which takes ${min(e.arriveAt - e.leaveAt)} min; \`minutes\` also counts waits for trains that aren't running yet.`);
  }
  out.push("Walks inside stations are estimated from platform positions and depths, not measured; the range allows for that.");
  out.push("Timetable estimate, not live train positions.");
  return out;
}

/** A clock time, naming the day when it falls before the service date's midnight (leaving the evening before). */
function clockOn(date: string, sec: number): string {
  return sec >= 0 ? formatClock(sec) : `${formatClock(sec)} ${dayLabel(addDays(date, -1))}`;
}

function closeAlternative(j: TypicalJourney): string | undefined {
  const close = j.alternatives.find((a) => a.durationSec.median - j.durationSec.median <= 120);
  if (!close) return undefined;
  const gap = Math.max(1, Math.ceil((close.durationSec.median - j.durationSec.median) / 60));
  return `An alternative with ${changesLabel(close.changes)} is within ${gap} min of the fastest route; either is reasonable.`;
}

function dayLabel(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-SG", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
}

function routeJson(route: RouteLeg[]) {
  return route.map((leg) =>
    leg.kind === "ride"
      ? { kind: leg.kind, line: leg.line, direction: direction(leg.towards), from: leg.from, to: leg.to, stops: leg.stops, minutes: min(leg.rideSec) }
      : { kind: leg.kind, at: leg.at, fromLine: leg.fromLine, toLine: leg.toLine, walkMinutes: min(leg.walkSec) },
  );
}

const optionJson = (o: RouteOption) => ({
  minutes: { median: min(o.durationSec.median), p10: min(o.durationSec.p10), p90: min(o.durationSec.p90) },
  route: routeJson(o.route),
  changes: o.changes,
  routeShare: Math.round(o.routeShare * 100) / 100,
});

/**
 * The answer as plain JSON for MCP clients and `--json`: whole minutes and
 * `HH:MM` clock times instead of the library's seconds after midnight.
 */
export function toJson(j: TypicalJourney) {
  const e = j.timetableEstimate;
  return {
    from: j.from,
    to: j.to,
    date: j.date,
    at: formatClock(j.at),
    ...optionJson(j),
    ...(j.arriveBy && {
      arriveBy: {
        by: formatClock(j.arriveBy.by),
        earlyMinutes: min(j.arriveBy.earlySec),
        leaveBy: formatClock(j.arriveBy.leaveBy),
        leaveTypical: formatClock(j.arriveBy.leaveTypical),
        fromTimetable: j.arriveBy.fromTimetable,
      },
    }),
    alternatives: j.alternatives.map((a) => ({
      ...(a.leaveBy !== undefined && { leaveBy: formatClock(a.leaveBy) }),
      ...optionJson(a),
    })),
    timetableEstimate: e
      ? {
          leaveAt: formatClock(e.leaveAt),
          boardAt: formatClock(e.boardAt),
          arriveAt: formatClock(e.arriveAt),
          ...(e.rides && { rides: e.rides.map((r) => ({ boardAt: formatClock(r.boardAt), alightAt: formatClock(r.alightAt), direction: direction(r.towards), stops: r.stops })) }),
        }
      : null,
    samples: j.samples,
    stale: j.stale,
    timetableDate: j.timetableDate,
    notes: notes(j),
  };
}
