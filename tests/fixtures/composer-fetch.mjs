import fixtures from "./managed.json" with { type: "json" };

// Every possible HTTP call is intercepted; this fixture never delegates to fetch.
globalThis.fetch = async (url, options) => {
  if (
    !String(url).startsWith("https://promoteapi.telegram.org/") ||
    options.method !== "POST" ||
    options.redirect !== "error"
  )
    throw new Error("Unexpected request");
  if (options.headers.Authorization !== "Bearer fixture-token")
    throw new Error("Unexpected credential");
  if (process.env.TG_MOCK_STATUS)
    return new Response("{}", { status: Number(process.env.TG_MOCK_STATUS) });
  const method = String(url).split("/").at(-1);
  const data = {
    getCurrentAccount: fixtures.account,
    getAdsList: fixtures.page,
    getAdsById: fixtures.page.ads,
    getAccountStats: fixtures.series,
    getAdStats: fixtures.series,
    getAccountReport: [{ ad_id: 1, currency: "TON", spent_budget: 0.12345 }],
  };
  if (!(method in data)) throw new Error("Unmocked method");
  return new Response(JSON.stringify({ ok: true, result: data[method] }));
};
