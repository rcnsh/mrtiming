// mrtiming as a Cloudflare Worker: the same MCP tools as `mrtiming mcp`, over
// Streamable HTTP at /mcp, for clients that only take a remote server (the
// Claude web and mobile apps). A daily cron keeps LTA's timetable in R2.
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import pkg from "../package.json" with { type: "json" };
import { createMcpServer } from "../src/mcp.ts";
import type { Env, ExecutionContext } from "./env.ts";
import { R2Timetable, TIMETABLE_KEY } from "./timetable.ts";

// One per isolate, so the parsed timetable outlives a request.
let timetable: R2Timetable | undefined;
const source = (env: Env) => (timetable ??= new R2Timetable(env.TIMETABLE, env.LTA_ACCOUNT_KEY));

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      const answer = mcp(request, env);
      // Other requests may be waiting on a timetable this one started
      // loading, so finish it even if this client goes away.
      ctx.waitUntil(answer);
      return answer;
    }
    if (pathname === "/" && (request.method === "GET" || request.method === "HEAD")) return status(request, env);
    return new Response("Not found\n", { status: 404 });
  },

  async scheduled(_controller: unknown, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      source(env)
        .refresh()
        .then(({ feed }) => console.log(`Timetable refreshed: version ${feed.feedVersion}, ends ${feed.feedEndDate}.`))
        .catch((e: unknown) => {
          // R2 keeps the last good zip; answers flag it once it runs out.
          console.error(`Timetable refresh failed: ${e instanceof Error ? e.message : String(e)}`);
          throw e;
        }),
    );
  },
};

async function mcp(request: Request, env: Env): Promise<Response> {
  // Without sessions a GET stream would never carry a message, only hold the
  // request open, and there's no session to DELETE. The spec allows 405 for
  // both, and clients then carry on with POST alone.
  if (request.method !== "POST") return new Response("Method not allowed\n", { status: 405, headers: { allow: "POST" } });
  // Stateless (no session id generator): a server and transport per request,
  // answered as plain JSON. The tools are pure functions of the timetable, so
  // there's no session to keep.
  const server = createMcpServer(source(env), pkg.version);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

async function status(request: Request, env: Env): Promise<Response> {
  const head = await env.TIMETABLE.head(TIMETABLE_KEY);
  const body = {
    name: "mrtiming",
    version: pkg.version,
    description: pkg.description,
    mcp: new URL("/mcp", request.url).href,
    source: pkg.homepage,
    timetable: head
      ? {
          downloaded: head.uploaded.toISOString(),
          feedVersion: head.customMetadata?.feedVersion || null,
          feedEndDate: head.customMetadata?.feedEndDate || null,
        }
      : null,
  };
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}
