import { strToU8, zipSync } from "fflate";
import { parseFeed, type Feed } from "../src/gtfs/feed.ts";
import { defaultWalkModel, type WalkModel } from "../src/walks.ts";

/**
 * Fixture platforms in one station share a position and level, so walks come
 * out as round numbers: 2 min to change inside a station, 5 min between
 * same-name stations, no street walk, and no uncertainty.
 */
export const fixtureWalks: WalkModel = {
  ...defaultWalkModel,
  crossPlatformSec: 120,
  changeOverheadSec: 300,
  accessOverheadSec: 0,
  uncertainty: { relative: 0, floorSec: 0 },
};

/**
 * A tiny network in LTA's GTFS shape, small enough to check by hand.
 *
 *   Line AA:  Xen (AA1) -- Yew (AA2) -- Zed (AA3)       every 5 min, 2 min a hop
 *   Line BB:              Yew (BB1) -- Wex (BB2)        every 4 min, 3 min a hop
 *   Line LR:                           Wex (LR1) -- Vale (LR2)  separate parent, same name
 *   Line DD:  Xen (DD1) ----------------- Wex (DD2)        every 10 min from 07:03, 9 min, no change
 *
 * Yew's BB1 platforms hang off parent AA2, like NS1 off EW24. Wex's LRT
 * station LR1 is its own parent with the same name, like BP1 at Choa Chu Kang.
 * AA runs eastbound only. Two late AA trips on the weekday service leave Xen
 * at 23:55 and 24:10, the second early on the following calendar day.
 */
export const DATE_WEEKDAY = "2026-12-07"; // Monday
export const DATE_HOLIDAY = "2026-12-08"; // Tuesday, weekday service removed, holiday service added

const hms = (sec: number) =>
  `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;

export function fixtureFiles(): Record<string, string> {
  const stops = [
    "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,platform_code,parent_station",
    "AA1,AA1,Xen,1.30,103.80,1,,",
    "AA1_A,AA1,Xen,1.30,103.80,0,A,AA1",
    "DD1_A,DD1,Xen,1.30,103.80,0,D,AA1",
    "AA2,AA2,Yew,1.31,103.81,1,,",
    "AA2_A,AA2,Yew,1.31,103.81,0,A,AA2",
    "BB1_A,BB1,Yew,1.31,103.81,0,C,AA2",
    "AA2_EA,AA2,A,1.31,103.81,2,,AA2",
    "AA3,AA3,Zed,1.32,103.82,1,,",
    "AA3_A,AA3,Zed,1.32,103.82,0,A,AA3",
    "BB2,BB2,Wex,1.33,103.83,1,,",
    "BB2_A,BB2,Wex,1.33,103.83,0,A,BB2",
    "DD2_A,DD2,Wex,1.33,103.83,0,D,BB2",
    "LR1,LR1,Wex,1.33,103.83,1,,",
    "LR1_A,LR1,Wex,1.33,103.83,0,1,LR1",
    "LR2,LR2,Vale,1.34,103.84,1,,",
    "LR2_A,LR2,Vale,1.34,103.84,0,1,LR2",
  ];
  const routes = [
    "route_id,agency_id,route_short_name,route_long_name,route_type,route_color,route_text_color",
    "AA_EAST,X,AA,Alpha Line,1,FF0000,FFFFFF",
    "BB_EAST,X,BB,Beta Line,1,00FF00,FFFFFF",
    "LR,X,LR,Light Rail,0,888888,FFFFFF",
    "DD_EAST,X,DD,Delta Line,1,0000FF,FFFFFF",
  ];
  const trips = ["route_id,service_id,trip_id,trip_headsign,direction_id,block_id"];
  const stopTimes = ["trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign"];
  const addTrip = (route: string, service: string, id: string, headsign: string, start: number, stopIds: string[], hop: number) => {
    trips.push(`${route},${service},${id},${headsign},0,`);
    stopIds.forEach((s, i) => {
      const t = start + i * hop;
      stopTimes.push(`${id},${hms(t)},${hms(t)},${s},${i + 1},`);
    });
  };
  for (const service of ["WD", "HOL"]) {
    for (let t = 7 * 3600, n = 0; t <= 9 * 3600; t += 300, n++) {
      addTrip("AA_EAST", service, `AA_${service}_${n}`, "Zed", t, ["AA1_A", "AA2_A", "AA3_A"], 120);
    }
    for (let t = 7 * 3600, n = 0; t <= 9 * 3600; t += 240, n++) {
      addTrip("BB_EAST", service, `BB_${service}_${n}`, "Wex", t, ["BB1_A", "BB2_A"], 180);
    }
    for (let t = 7 * 3600, n = 0; t <= 9 * 3600; t += 360, n++) {
      addTrip("LR", service, `LR_${service}_${n}`, "Vale", t, ["LR1_A", "LR2_A"], 120);
    }
    for (let t = 7 * 3600 + 180, n = 0; t <= 9 * 3600; t += 600, n++) {
      addTrip("DD_EAST", service, `DD_${service}_${n}`, "Wex", t, ["DD1_A", "DD2_A"], 540);
    }
  }
  addTrip("AA_EAST", "WD", "AA_WD_2355", "Zed", 23 * 3600 + 55 * 60, ["AA1_A", "AA2_A", "AA3_A"], 120);
  addTrip("AA_EAST", "WD", "AA_WD_LATE", "Zed", 24 * 3600 + 600, ["AA1_A", "AA2_A", "AA3_A"], 120);

  return {
    "agency.txt": "agency_id,agency_name,agency_url,agency_timezone\nX,Test,https://example.com,Asia/Singapore\n",
    "stops.txt": stops.join("\n") + "\n",
    "routes.txt": routes.join("\r\n") + "\r\n",
    "trips.txt": trips.join("\n") + "\n",
    "stop_times.txt": stopTimes.join("\n") + "\n",
    "calendar.txt": [
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
      "WD,1,1,1,1,1,0,0,20260101,20261231",
    ].join("\n"),
    "calendar_dates.txt": ["service_id,date,exception_type", "WD,20261208,2", "HOL,20261208,1"].join("\n"),
    "feed_info.txt":
      "feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version\nTest,https://example.com,en,20260101,20261231,0.1\n",
  };
}

export function fixtureFeed(): Feed {
  return parseFeed(fixtureFiles());
}

export const toBytes = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)]));

export function fixtureZip(files = fixtureFiles()): Uint8Array {
  return zipSync(toBytes(files));
}

/**
 * A feed for one case: stations by code and name, and daily trips as
 * `[platform, "H:MM"]` calls. Platforms are `<code>_<letter>`; every station
 * is at one spot.
 */
export function tinyFeed(stations: Record<string, string>, trips: { id: string; line: string; to: string; calls: [string, string][] }[]): Feed {
  const platforms = [...new Set(trips.flatMap((t) => t.calls.map(([p]) => p)))];
  return parseFeed({
    "stops.txt": [
      "stop_id,stop_code,stop_name,stop_lat,stop_lon,location_type,platform_code,parent_station",
      ...Object.entries(stations).map(([code, name]) => `${code},${code},${name},1.3,103.8,1,,`),
      ...platforms.map((p) => `${p},${p.split("_")[0]},${stations[p.split("_")[0]!]},1.3,103.8,0,${p.split("_")[1]},${p.split("_")[0]}`),
    ].join("\n"),
    "routes.txt": ["route_id,route_short_name", ...new Set(trips.map((t) => `${t.line},${t.line}`))].join("\n"),
    "trips.txt": ["route_id,service_id,trip_id,trip_headsign", ...trips.map((t) => `${t.line},D,${t.id},${t.to}`)].join("\n"),
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      ...trips.flatMap((t) => t.calls.map(([p, at], i) => `${t.id},${at}:00,${at}:00,${p},${i + 1}`)),
    ].join("\n"),
    "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nD,1,1,1,1,1,1,1,20260101,20261231\n",
  });
}
