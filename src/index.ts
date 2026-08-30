import {
  insertSpikeArticles,
  makeSpikeArticles,
  parseFeedDocument,
} from "./spike";

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/healthz") {
    return Response.json({ status: "ok", phase: "quota-spike" });
  }

  if (request.method === "POST" && url.pathname === "/__spike/parse") {
    return Response.json(parseFeedDocument(await request.text()));
  }

  if (request.method === "POST" && url.pathname === "/__spike/bulk") {
    const requested = Number(url.searchParams.get("count") ?? "2000");
    const count = Number.isInteger(requested) && requested >= 0 && requested <= 2_000
      ? requested
      : 2_000;
    const inserted = await insertSpikeArticles(env.DB, makeSpikeArticles(count));
    return Response.json({ attempted: count, inserted });
  }

  return new Response("Not found", { status: 404 });
}

export default {
  fetch: handleRequest,
  async scheduled(_controller, env): Promise<void> {
    await env.DB.prepare("SELECT 1").first();
    console.log(JSON.stringify({ event: "quota_spike_scheduled", status: "ok" }));
  },
} satisfies ExportedHandler<Env>;
