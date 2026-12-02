/// <reference types="bun" />
import http from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { initConfig, storage } from "devlensio";
import { registerTools } from "./tools.js";
import * as q from "../core/queries.js";

const INSTRUCTIONS = [
  "DevLens explores analyzed snapshots of TypeScript, JavaScript, Python, Java, Go and Rust repositories.",
  "Graph relationships come from static analysis; technical, business and security summaries are optional.",
  "",
  "Choose the smallest tool that answers the question:",
  "- resolve_context: locate a definition or explain an unfamiliar feature; use intent='flow' to trace a path.",
  "- find_symbols: look up a known identifier or path fragment. Use IDMAP from resolve_context for full node IDs.",
  "- get_node: inspect a known node. Use include=['metadata','callees'] for call sites and targets, or include=['code'] for source.",
  "- blast_radius: list graph dependents or dependencies within a radius, or compare two analyzed commits.",
  "- repo: list snapshots, analyze structure, or check freshness and summary coverage.",
  "",
  "Turn tool evidence into an answer, not a packet dump. Lead with the answer, honor the user's format, and cite repo-relative file:line evidence.",
  "- Flow: use resolve_context(intent='flow'). For a multi-step path, draw a small fenced Mermaid flowchart TD; if Mermaid is unavailable, use a numbered walkthrough with indented branches.",
  "  Resolve packet IDs to readable symbol names. For example, A[\"Handler\"] -->|calls #3| B[\"Service\"]. Preserve actual edge direction and type; never connect sibling callees just because their ordinals are adjacent.",
  "  Label confirmed branches, awaits, concurrent work and deferred callbacks where they matter. Use a sequence diagram only when source supports the interaction order.",
  "- Definition or lookup: give the declaration path and line first; if ambiguous, show a short list of candidates with their kinds and paths.",
  "- Node detail: explain purpose, inputs/outputs and relevant side effects; quote only the source needed to answer, with lines. Distinguish recorded call sites from resolved targets.",
  "- Dependencies or change impact: separate upstream from downstream, direct from indirect, and graph evidence from potential breakage. Group commit changes by kind; note the radius and any truncation.",
  "- Repo or architecture: for repo actions, summarize snapshot, freshness or coverage as relevant and give the next useful action. For an overview, map major areas to responsibilities and entry points.",
  "",
  "Read FLOW #n as a lexical position within one caller, not a global sequence or runtime order.",
  "Use at=path:line when present. Unmarked edges are relationships, not ordered steps.",
  "Verify branches, scheduling and exact behavior against source; missing positions do not mean no calls.",
  "Use file search for literal occurrences and references the graph does not model.",
  "",
  "Use repoPath when the server runs outside the checkout or selects the wrong repo. No graphId required.",
  "The latest analyzed snapshot can lag the checkout; use repo(action='freshness', repoPath=...) to check.",
  "Use repo(action='analyze', path=...) for a structure refresh; it does not generate new summaries.",
].join("\n");

// Build a fully-configured MCP server (tools + instructions). Factory form so the
// HTTP transport can create its own instance(s) later without duplicating setup.
export function buildMcpServer(): McpServer {
  const server = new McpServer(
    { name: "devlens", version: "0.1.0" },
    { instructions: INSTRUCTIONS }
  );
  registerTools(server);

  // ── Resources (A1) — cacheable, host-managed discovery ──────────────────────

  server.registerResource(
    "repos",
    "devlens://repos",
    {
      description: "All analyzed DevLens graphs (graphId, repo path, framework, latest commit)",
      mimeType: "application/json",
    },
    async () => ({
      contents: [{ uri: "devlens://repos", mimeType: "application/json", text: JSON.stringify(q.listRepos()) }],
    })
  );

  server.registerResource(
    "graph-meta",
    new ResourceTemplate("devlens://graph/{graphId}/meta", { list: undefined }),
    {
      description: "Metadata for one graph — fingerprint, commit list, summarized commits",
      mimeType: "application/json",
    },
    async (_uri, params) => {
      const graphId = Array.isArray(params.graphId) ? params.graphId[0] : params.graphId;
      const meta = storage.getGraphMeta(graphId);
      return {
        contents: [{ uri: `devlens://graph/${graphId}/meta`, mimeType: "application/json", text: JSON.stringify(meta ?? { error: "not found" }) }],
      };
    }
  );

  return server;
}

// stdout is the JSON-RPC channel for the stdio transport. initConfig() and the
// engine pipeline log via console.log → stdout, which corrupts that stream.
// Redirect stray logging to stderr. Done at START time, not module load, so that
// importing this module from the CLI does not globally hijack the CLI's stdout.
function redirectStdoutLogsToStderr(): void {
  console.log = (...args: unknown[]) => console.error(...args);
  console.info = (...args: unknown[]) => console.error(...args);
  console.debug = (...args: unknown[]) => console.error(...args);
}

// Foreground stdio MCP server — what an editor/MCP client spawns per session.
export async function startMcpStdio(): Promise<void> {
  redirectStdoutLogsToStderr();
  await initConfig();

  const server = buildMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[devlens-mcp] server running on stdio");
}

// Foreground Streamable HTTP MCP server — for a shared/background instance.
// Run in the foreground; background it with your own process manager (pm2,
// systemd, nohup, &). Stateless mode: a fresh server+transport per request, so
// there is no session state to manage and no registry needed.
export async function startMcpHttp(opts: { port: number }): Promise<void> {
  await initConfig();

  // Session id → transport. A session is created on the initialize request and
  // reused for that client's subsequent requests (tool calls, SSE stream).
  const transports = new Map<string, StreamableHTTPServerTransport>();

  const httpServer = http.createServer(async (req, res) => {
    if (req.url !== "/mcp" && req.url !== "/") {
      res.writeHead(404).end();
      return;
    }

    try {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      // GET (open SSE stream) / DELETE (terminate) for an existing session.
      if (req.method === "GET" || req.method === "DELETE") {
        const existing = sessionId ? transports.get(sessionId) : undefined;
        if (!existing) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Unknown or missing session id" }, id: null }));
          return;
        }
        await existing.handleRequest(req, res);
        return;
      }

      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }

      const body = await readJsonBody(req);
      let transport = sessionId ? transports.get(sessionId) : undefined;

      if (!transport) {
        // No session yet — must be an initialize request. Create a session.
        if (!isInitializeRequest(body)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "No valid session id; expected initialize" }, id: null }));
          return;
        }
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            transports.set(sid, transport!);
          },
        });
        transport.onclose = () => {
          if (transport!.sessionId) transports.delete(transport!.sessionId);
        };
        const server = buildMcpServer();
        await server.connect(transport);
      }

      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error("[devlens-mcp:http] request error:", err);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }));
      }
    }
  });

  httpServer.listen(opts.port, () => {
    console.error(`[devlens-mcp] Streamable HTTP server on http://localhost:${opts.port}/mcp`);
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf-8");
  return raw ? JSON.parse(raw) : undefined;
}

// Allow `bun src/mcp/index.ts` to keep working standalone.
if (import.meta.main) {
  startMcpStdio().catch((err) => {
    console.error("[devlens-mcp] fatal:", err);
    process.exit(1);
  });
}