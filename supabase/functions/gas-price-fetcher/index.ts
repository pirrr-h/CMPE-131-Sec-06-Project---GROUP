// Poolr Gas Price Fetcher — Supabase Edge Function
//
// What this function does, in one paragraph:
//   Poolr computes every trip fare from a gas price, but nothing ever
//   fetched a live one: the gas_prices table sat empty (or stale) and
//   current_gas_price() fell back to the $4.80 default in app_settings.
//   This function is the missing fetch step the SAD/SFDS names as the
//   EIA API. Once a week it calls the U.S. Energy Information
//   Administration open-data API for the latest California regular
//   gasoline retail price, and upserts that one number into gas_prices
//   under region 'CA'. From then on current_gas_price() returns the
//   live weekly price instead of the default, and set_trip_fare stamps
//   it onto every newly published trip. It writes nothing else and
//   touches no trip, payment, or user row.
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
// On failure it writes nothing: if the EIA call fails or returns a
//   price that fails the sanity check, the old cached price (or the
//   $4.80 default) keeps serving fares exactly as before, and the
//   function answers with the error so the failure shows in the
//   Edge Function logs instead of silently poisoning fares.

import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const EIA_API_KEY = Deno.env.get("EIA_API_KEY")!;
const GAS_PRICE_SECRET = Deno.env.get("GAS_PRICE_SECRET")!;

// The EIA series this function reads: California Regular All
// Formulations retail gasoline, dollars per gallon, weekly. It is
// read through the native v2 route (petroleum/pri/gnd) with the
// series as a facet: the v1-style series id does NOT resolve under
// the v2 /seriesid/ route (EIA answers 404 "Series ID is not
// valid" — verified live 2026-11-29), while the native route
// returns the series under its usual id. Poolr is a San Jose
// project, so California is the region fares are priced on; the
// gas_prices table is keyed by region, so this row is stored as
// region 'CA'.
const EIA_SERIES_ID = "EMM_EPMR_PTE_SCA_DPG";
const REGION = "CA";

// A fetched price outside this band is a bad read, not a real price:
// California regular gasoline has never been near either end, so the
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

// fetchLatestPrice: asks the EIA open-data API for the newest weekly
// value of the California regular gasoline series and returns its
// price and period. The response rows arrive newest first, so the
// first row is the latest release. A non-200 answer, an empty data
// array, or a non-numeric value throws, and the caller stores nothing.
async function fetchLatestPrice() {
  const url =
    `https://api.eia.gov/v2/petroleum/pri/gnd/data/` +
    `?api_key=${encodeURIComponent(EIA_API_KEY)}` +
    `&frequency=weekly&data[0]=value` +
    `&facets[series][]=${EIA_SERIES_ID}` +
    `&sort[0][column]=period&sort[0][direction]=desc&length=1`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`EIA API answered ${res.status}.`);
  const body = await res.json();
  const row = body?.response?.data?.[0];
  const price = Number(row?.value);
  if (!row || !Number.isFinite(price)) {
    throw new Error("EIA API returned no usable price row.");
  }
  if (price < MIN_SANE_PRICE || price > MAX_SANE_PRICE) {
    throw new Error(`EIA price $${price} failed the sanity check.`);
  }
  return { price, period: String(row.period) };
}

// readPreviousPrice: reads the currently cached 'CA' price, or null
// when gas_prices has no 'CA' row yet. Only used for the answer, so
// the caller can report what changed.
async function readPreviousPrice() {
  const { data } = await admin
    .from("gas_prices")
    .select("price")
    .eq("region", REGION)
    .maybeSingle();
  return data ? Number(data.price) : null;
}

// storePrice: upserts the fetched price into gas_prices under region
// 'CA' and stamps fetched_at now, so current_gas_price() picks it up
// on the next fare calculation. The upsert is idempotent: re-running
// the same weekly release writes the same row again.
async function storePrice(price: number) {
  const { error } = await admin
    .from("gas_prices")
    .upsert(
      { region: REGION, price, fetched_at: new Date().toISOString() },
      { onConflict: "region" },
    );
  if (error) throw new Error(`Could not store gas price: ${error.message}`);
}

// The HTTP entry point. pg_cron (via pg_net) POSTs here once a week
// with the x-gas-price-secret header and an empty JSON body. It
// checks the secret, fetches the latest EIA weekly price, stores it,
// and answers with the new price, its EIA period, and the price it
// replaced. Any failure before the store leaves gas_prices untouched,
// so fares keep using the previous price or the default.
Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);
  if (!GAS_PRICE_SECRET || req.headers.get("x-gas-price-secret") !== GAS_PRICE_SECRET) {
    return json({ error: "Forbidden." }, 403);
  }
  if (!EIA_API_KEY) return json({ error: "EIA_API_KEY is not set." }, 500);

  try {
    const previousPrice = await readPreviousPrice();
    const latest = await fetchLatestPrice();
    await storePrice(latest.price);
    return json({
      region: REGION,
      price: latest.price,
      period: latest.period,
      previous_price: previousPrice,
      source: `EIA ${EIA_SERIES_ID} (weekly)`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown gas price error.";
    console.error(`gas price fetch failed: ${message}`);
    return json({ error: message }, 502);
  }
});
