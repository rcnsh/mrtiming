const BASE = "https://datamall2.mytransport.sg/ltaodataservice";

/**
 * Download LTA's GTFS Schedule (Train) zip with a DataMall AccountKey.
 *
 * DataMall answers with a signed S3 link that expires after 15 minutes, so
 * this fetches it straight away and returns the bytes. Keep the file, never
 * the link.
 */
export async function downloadTrainSchedule(
  accountKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const res = await fetchImpl(`${BASE}/GTFSScheduleTrain`, {
    headers: { AccountKey: accountKey, accept: "application/json" },
  });
  if (!res.ok) throw new Error(`DataMall GTFSScheduleTrain: HTTP ${res.status}`);
  const body = (await res.json()) as { value?: { link?: string; Link?: string }[] };
  // The API returns lowercase `link`; the PDF guide shows `Link`.
  const link = body.value?.[0]?.link ?? body.value?.[0]?.Link;
  if (!link) throw new Error("DataMall GTFSScheduleTrain: no link in response");
  const file = await fetchImpl(link);
  if (!file.ok) throw new Error(`GTFS Schedule download: HTTP ${file.status}`);
  return new Uint8Array(await file.arrayBuffer());
}
