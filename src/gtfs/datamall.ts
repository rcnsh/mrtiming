const BASE = "https://datamall2.mytransport.sg/ltaodataservice";

/**
 * How long to wait before giving up, so a stalled connection can't hold up an
 * answer for good. The file is about 4 MB: its limit allows a slow connection.
 */
const LINK_TIMEOUT_MS = 10_000;
const FILE_TIMEOUT_MS = 5 * 60_000;

/**
 * Download LTA's GTFS Schedule (Train) zip with a DataMall AccountKey.
 *
 * DataMall answers with a signed S3 link that expires after 15 minutes, so
 * this fetches it straight away and returns the bytes. Keep the file, never
 * the link.
 */
export async function downloadTrainSchedule(accountKey: string): Promise<Uint8Array> {
  const res = await fetch(`${BASE}/GTFSScheduleTrain`, {
    headers: { AccountKey: accountKey, accept: "application/json" },
    signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`DataMall GTFSScheduleTrain: HTTP ${res.status}`);
  const body = (await res.json()) as { value?: { link?: string; Link?: string }[] };
  // The API returns lowercase `link`; the PDF guide shows `Link`.
  const link = body.value?.[0]?.link ?? body.value?.[0]?.Link;
  if (!link) throw new Error("DataMall GTFSScheduleTrain: no link in response");
  const file = await fetch(link, { signal: AbortSignal.timeout(FILE_TIMEOUT_MS) });
  if (!file.ok) throw new Error(`GTFS Schedule download: HTTP ${file.status}`);
  return new Uint8Array(await file.arrayBuffer());
}
