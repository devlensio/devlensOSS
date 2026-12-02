import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer } from "./index.js";

test("MCP initialization tells clients how to turn graph evidence into answers", async () => {
  const server = buildMcpServer();
  const client = new Client({ name: "instructions-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const instructions = client.getInstructions();
    expect(instructions).toContain("Mermaid flowchart TD");
    expect(instructions).toContain("numbered walkthrough");
    expect(instructions).toContain("never connect sibling callees");
    expect(instructions).toContain("not a global sequence or runtime order");
    const { tools } = await client.listTools();
    for (const { name } of tools) expect(instructions).toContain(name);
    const context = tools.find(({ name }) => name === "resolve_context");
    expect(context?.description).toContain("intent='flow'");
    expect(context?.description).toContain("IDMAP");
    expect(context?.description).not.toContain("Manage analyzed snapshots");
  } finally {
    await client.close();
    await server.close();
  }
});
