import type { Feed } from "./gtfs/feed.ts";

/** A calendar date as `YYYY-MM-DD`. Service days are Singapore dates. */
export type IsoDate = string;

/**
 * The service ids running on a date: calendar.txt rows whose weekday and
 * date range match, plus calendar_dates.txt additions, minus its removals.
 * LTA mixes per-line services (SERVICE_WD_CCL) with one-off dated ones
 * (SERVICE_PH_20261206), so never infer services from WD/WE/PH alone.
 */
export function activeServices(feed: Feed, date: IsoDate): Set<string> {
  const ymd = toYmd(date);
  const weekday = mondayFirstWeekday(date);
  const active = new Set<string>();
  for (const row of feed.calendar) {
    if (row.days[weekday] && row.startDate <= ymd && ymd <= row.endDate) active.add(row.serviceId);
  }
  for (const ex of feed.calendarDates) {
    if (ex.date !== ymd) continue;
    if (ex.exceptionType === 1) active.add(ex.serviceId);
    else active.delete(ex.serviceId);
  }
  return active;
}

export function toYmd(date: IsoDate): string {
  assertIsoDate(date);
  return date.replaceAll("-", "");
}

export function addDays(date: IsoDate, days: number): IsoDate {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 0 Monday … 6 Sunday. */
export function mondayFirstWeekday(date: IsoDate): number {
  return (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
}

export function singaporeToday(now = new Date()): IsoDate {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

function assertIsoDate(date: string): void {
  // Date.parse rolls 2026-02-30 over to 2 March, so check the round trip.
  const t = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== date) {
    throw new Error(`expected a YYYY-MM-DD date, got ${JSON.stringify(date)}`);
  }
}

/** The time of day in Singapore as `HH:MM`. */
export function singaporeClock(now = new Date()): string {
  return new Date(now.getTime() + 8 * 3600_000).toISOString().slice(11, 16);
}

/**
 * The date whose timetable answers for `date`. Inside the feed's calendar
 * that's the date itself. Past its end, it's the latest same-weekday date the
 * feed covers that has no one-off dated service, so answers keep coming from
 * the last timetable (flagged stale by the caller) rather than failing.
 */
export function timetableDateFor(feed: Feed, date: IsoDate): IsoDate {
  const ymd = toYmd(date);
  if (feed.calendar.length === 0) return date;
  const first = feed.calendar.reduce((m, r) => (r.startDate < m ? r.startDate : m), feed.calendar[0]!.startDate);
  const last = feed.calendar.reduce((m, r) => (r.endDate > m ? r.endDate : m), feed.calendar[0]!.endDate);
  if (ymd < first) throw new Error(`${date} is before LTA's timetable starts (${fromYmd(first)})`);
  if (ymd <= last) return date;
  const exceptions = new Set(feed.calendarDates.map((d) => d.date));
  const oneOff = new Set(feed.calendar.filter((r) => r.startDate === r.endDate).map((r) => r.serviceId));
  const end = fromYmd(last);
  const back = (mondayFirstWeekday(end) - mondayFirstWeekday(date) + 7) % 7;
  for (let d = addDays(end, -back); toYmd(d) >= first; d = addDays(d, -7)) {
    if (exceptions.has(toYmd(d))) continue;
    const services = activeServices(feed, d);
    if (services.size > 0 && ![...services].some((s) => oneOff.has(s))) return d;
  }
  throw new Error(`LTA's timetable has no regular day to stand in for ${date}`);
}

/** `YYYYMMDD`, as the feed writes dates, to `YYYY-MM-DD`. */
export function fromYmd(ymd: string): IsoDate {
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}
