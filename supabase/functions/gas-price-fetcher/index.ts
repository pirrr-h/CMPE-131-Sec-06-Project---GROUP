// Poolr Gas Price Fetcher — Supabase Edge Function
//
// What this function does, in one paragraph:
//   Poolr computes every trip fare from a gas price, and the price is
//   regional: a trip is priced on the gas price where it starts. Once
//   a week this function calls the U.S. Energy Information
//   Administration open-data API for the latest weekly regular
//   gasoline retail price of every region Poolr prices on — the nine
//   states EIA publishes a state series for, the five PADD districts,
//   and the U.S. average — and upserts one row per region into
//   gas_prices. current_gas_price(region) then answers a fare lookup
//   with the trip's state price when EIA publishes one, else its PADD
//   district price, else the U.S. average, else the $4.80 default in
//   app_settings. It writes nothing but gas_prices rows and touches
//   no trip, payment, or user row.
//
// How it runs:
//   pg_cron calls it once a week on Monday afternoon (see
//   Poolr-EIA-Gas-Price-Cron.sql) through pg_net, after the EIA weekly
//   release. There is no user involved, so instead of a user login it
//   checks a shared secret header (x-gas-price-secret vs the
//   GAS_PRICE_SECRET function secret). Deploy it with --no-verify-jwt
//   (like stripe-webhook and payment-drainer) because the cron call
//   carries no Supabase user token; the secret check inside is the gate.
//
// What it needs as function secrets (set with `supabase secrets set`):
//   EIA_API_KEY — free key from https://www.eia.gov/opendata/
//   GAS_PRICE_SECRET — any random string, shared with the cron SQL.
//
// On failure it stores nothing for the failed region: if the EIA call
//   fails, every region keeps its previous cached price. A single
//   region whose row is missing or fails the sanity check is skipped
//   and named in the answer, while the other regions still update —
//   one bad series can never poison or freeze the rest.

import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const EIA_API_KEY = Deno.env.get("EIA_API_KEY")!;
const GAS_PRICE_SECRET = Deno.env.get("GAS_PRICE_SECRET")!;

// The regions Poolr prices on, each paired with the EIA series that
// publishes its weekly regular gasoline retail price (dollars per
// gallon). Series are read through the native v2 route
// (petroleum/pri/gnd) with the series as facets: the v1-style series
// ids do NOT resolve under the v2 /seriesid/ route (EIA answers 404
// "Series ID is not valid" — verified live 2026-11-29), while the
// native route returns each series under its usual id. EIA publishes
// a state series for only nine states, so the five PADD districts and
// the U.S. average are fetched too: current_gas_price() falls back
// state -> PADD -> U.S. -> default. Metro series (San Francisco, Los
// Angeles, ...) are deliberately not fetched: a trip is priced by the
// state it starts in, and the state series is the price of record for
// it. Verified against the live API for the week of 2026-11-23,
// which listed exactly these state series and no others.
const REGIONS: { region: string; series: string }[] = [
  { region: "US", series: "EMM_EPMR_PTE_NUS_DPG" },
  { region: "PADD1", series: "EMM_EPMR_PTE_R10_DPG" },
  { region: "PADD2", series: "EMM_EPMR_PTE_R20_DPG" },
  { region: "PADD3", series: "EMM_EPMR_PTE_R30_DPG" },
  { region: "PADD4", series: "EMM_EPMR_PTE_R40_DPG" },
  { region: "PADD5", series: "EMM_EPMR_PTE_R50_DPG" },
  { region: "CA", series: "EMM_EPMR_PTE_SCA_DPG" },
  { region: "CO", series: "EMM_EPMR_PTE_SCO_DPG" },
  { region: "FL", series: "EMM_EPMR_PTE_SFL_DPG" },
  { region: "MA", series: "EMM_EPMR_PTE_SMA_DPG" },
  { region: "MN", series: "EMM_EPMR_PTE_SMN_DPG" },
  { region: "NY", series: "EMM_EPMR_PTE_SNY_DPG" },
  { region: "OH", series: "EMM_EPMR_PTE_SOH_DPG" },
  { region: "TX", series: "EMM_EPMR_PTE_STX_DPG" },
  { region: "WA", series: "EMM_EPMR_PTE_SWA_DPG" },
];

// A fetched price outside this band is a bad read, not a real price:
// U.S. regular gasoline has never been near either end, so the
// function refuses to store it and keeps the previous cached price.
const MIN_SANE_PRICE = 1.0;
const MAX_SANE_PRICE = 20.0;

const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// json: turns a value into a JSON HTTP response with the given status.
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// fetchLatestPrices: asks the EIA open-data API for the newest weekly
// value of every region's series in a single call and returns a map
// from region to its price and period. The rows arrive newest first,
// so the first row seen for a series is its latest release. A region
// whose series is absent, non-numeric, or outside the sanity band is
// left out of the map and reported in `skipped`; a non-200 answer
// throws, and the caller stores nothing at all.
async function fetchLatestPrices() {
  const facets = REGIONS
    .map((r) => `&facets[series][]=${r.series}`)
    .join("");
  const url =
    `https://api.eia.gov/v2/petroleum/pri/gnd/data/` +
    `?api_key=${encodeURIComponent(EIA_API_KEY)}` +
    `&frequency=weekly&data[0]=value` +
    facets +
    `&sort[0][column]=period&sort[0][direction]=desc&length=100`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`EIA API answered ${res.status}.`);
  const body = await res.json();
  const rows: Record<string, unknown>[] = body?.response?.data ?? [];
  const seriesToRegion = new Map(REGIONS.map((r) => [r.series, r.region]));
  const prices = new Map<string, { price: number; period: string }>();
  for (const row of rows) {
    const region = seriesToRegion.get(String(row.series));
    if (!region || prices.has(region)) continue;
    const price = Number(row.value);
    if (Number.isFinite(price) && price >= MIN_SANE_PRICE && price <= MAX_SANE_PRICE) {
      prices.set(region, { price, period: String(row.period) });
    }
  }
  const skipped = REGIONS.map((r) => r.region).filter((region) => !prices.has(region));
  return { prices, skipped };
}

// readPreviousPrices: reads every currently cached price into a map
// from region to price. Only used for the answer, so the caller can
// report what changed.
async function readPreviousPrices() {
  const { data } = await admin.from("gas_prices").select("region, price");
  const previous = new Map<string, number>();
  for (const row of data ?? []) previous.set(String(row.region), Number(row.price));
  return previous;
}

// storePrices: upserts one gas_prices row per fetched region and
// stamps fetched_at now, so current_gas_price() picks the new prices
// up on the next fare calculation. The upsert is idempotent:
// re-running the same weekly release writes the same rows again.
async function storePrices(prices: Map<string, { price: number; period: string }>) {
  const fetchedAt = new Date().toISOString();
  const rows = [...prices.entries()].map(([region, latest]) => ({
    region,
    price: latest.price,
    fetched_at: fetchedAt,
  }));
  const { error } = await admin
    .from("gas_prices")
    .upsert(rows, { onConflict: "region" });
  if (error) throw new Error(`Could not store gas prices: ${error.message}`);
}

// The HTTP entry point. pg_cron (via pg_net) POSTs here once a week
// with the x-gas-price-secret header and an empty JSON body. It
// checks the secret, fetches the latest EIA weekly price for every
// region, stores them, and answers with each region's new price, the
// EIA period, the price it replaced, and any regions that were
// skipped. If the EIA call itself fails, nothing is stored, so fares
// keep using the previous prices or the default.
Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);
  if (!GAS_PRICE_SECRET || req.headers.get("x-gas-price-secret") !== GAS_PRICE_SECRET) {
    return json({ error: "Forbidden." }, 403);
  }
  if (!EIA_API_KEY) return json({ error: "EIA_API_KEY is not set." }, 500);

  try {
    const previous = await readPreviousPrices();
    const { prices, skipped } = await fetchLatestPrices();
    if (prices.size === 0) {
      throw new Error("EIA API returned no usable price rows.");
    }
    await storePrices(prices);
    const updated = [...prices.entries()].map(([region, latest]) => ({
      region,
      price: latest.price,
      period: latest.period,
      previous_price: previous.get(region) ?? null,
    }));
    return json({ updated, skipped, source: "EIA petroleum/pri/gnd (weekly)" });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown gas price error.";
    console.error(`gas price fetch failed: ${message}`);
    return json({ error: message }, 502);
  }
});
