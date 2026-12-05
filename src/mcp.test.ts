import { expect, test } from "bun:test";
import { handleMailMcpMessage } from "./mcp.js";

const options = {
  serverName: "yandex-mail",
  handleTool: async (name: string) => `tool:${name}`,
  handleResource: async (uri: string) => ({
    mimeType: "application/pdf",
    blob: Buffer.from("%PDF"),
    filename: uri.includes("report") ? "report.pdf" : null,
  }),
};

test("initialize declares tools and resources", async () => {
  const response = await handleMailMcpMessage(
    { id: 1, method: "initialize", params: {} },
    options,
  );
  expect(response).toMatchObject({
    id: 1,
    result: {
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "yandex-mail" },
    },
  });
});

test("resources/list is empty; templates name mail attachment URI", async () => {
  expect(
    await handleMailMcpMessage(
      { id: 2, method: "resources/list", params: {} },
      options,
    ),
  ).toMatchObject({ result: { resources: [] } });
  const templates = await handleMailMcpMessage(
    { id: 3, method: "resources/templates/list", params: {} },
    options,
  );
  expect(templates).toMatchObject({
    result: {
      resourceTemplates: [
        {
          uriTemplate: "mail://{folder}/{uid}/part/{section}",
          name: "mail-attachment",
        },
      ],
    },
  });
});

test("resources/read returns base64 blob", async () => {
  const response = await handleMailMcpMessage(
    {
      id: 4,
      method: "resources/read",
      params: { uri: "mail://INBOX/1/part/2" },
    },
    options,
  );
  expect(response).toEqual({
    jsonrpc: "2.0",
    id: 4,
    result: {
      contents: [
        {
          uri: "mail://INBOX/1/part/2",
          mimeType: "application/pdf",
          blob: Buffer.from("%PDF").toString("base64"),
        },
      ],
    },
  });
});

test("resources/read maps handler errors to JSON-RPC error", async () => {
  const response = await handleMailMcpMessage(
    { id: 5, method: "resources/read", params: { uri: "bad" } },
    {
      ...options,
      handleResource: async () => {
        throw new Error("too large");
      },
    },
  );
  expect(response).toMatchObject({
    id: 5,
    error: { code: -32000, message: "too large" },
  });
});

test("read_email tool description points at FetchMcpResource", async () => {
  const listed = await handleMailMcpMessage(
    { id: 6, method: "tools/list", params: {} },
    options,
  );
  const tools = (
    listed as {
      result: { tools: Array<{ name: string; description: string }> };
    }
  ).result.tools;
  const read = tools.find((tool) => tool.name === "read_email");
  expect(read?.description).toContain("FetchMcpResource");
  expect(read?.description).toContain("mail://");
});
