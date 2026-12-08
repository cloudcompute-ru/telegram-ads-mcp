// Synthetic provider only: never delegates to network fetch.
const ad = {
  ad_id: 7,
  currency: "TON",
  placement: "search_result",
  is_paused: true,
  remaining_budget: 0,
  spent_budget: 0,
};
if (process.env.TG_MOCK_AD_STATE === "active") {
  delete ad.is_paused;
  ad.status = "active";
  ad.remaining_budget = 1;
}
if (process.env.TG_MOCK_AD_STATE === "unknown") {
  delete ad.is_paused;
}
globalThis.fetch = async (url, options) => {
  if (
    !String(url).startsWith("https://promoteapi.telegram.org/") ||
    options.redirect !== "error" ||
    options.headers.Authorization !== "Bearer fixture-token"
  )
    throw new Error("Unexpected request");
  const method = String(url).split("/").at(-1);
  const args = JSON.parse(options.body);
  if (method === "getCurrentAccount")
    return Response.json({
      ok: true,
      result: { account_id: "account-a", currency: "TON", remaining_budget: 50 },
    });
  if (args.account_id !== "account-a") throw new Error("Wrong account");
  if (method === "createAd") {
    if (
      args.initial_budget !== 0 ||
      args.is_paused !== true ||
      args.schedule ||
      args.activate_date ||
      !args.idempotency_key
    )
      throw new Error("Wrong create controls");
    ad.title = args.title;
    return Response.json({ ok: true, result: ad });
  }
  if (method === "getAdsById") return Response.json({ ok: true, result: [ad] });
  throw new Error("Unmocked method");
};
