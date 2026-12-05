import { createInterface } from "node:readline";

interface JsonRpcRequest {
  id?: number | string;
  method?: string;
  params?: unknown;
}

/**
 * `title` of a tool and of its arguments is what the chat shows people
 * (ADR 0214): «Отправка письма», «Кому», «Тема».
 */
const TOOLS = [
  {
    name: "list_folders",
    title: "Список папок",
    annotations: { readOnlyHint: true },
    description: "List mailbox folders",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "search_emails",
    title: "Поиск писем",
    annotations: { readOnlyHint: true },
    description:
      "Search messages by text (any language). Returns up to limit (default 20, max 50) newest matches: uid, date, sender, subject, unread mark. Pass the uid to read_email.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", title: "Запрос" },
        folder: { type: "string", title: "Папка" },
        limit: { type: "number", title: "Сколько писем" },
      },
      required: ["query"],
    },
  },
  {
    name: "read_email",
    title: "Чтение письма",
    annotations: { readOnlyHint: true },
    description:
      "Read one message by IMAP UID: sender, recipients, date, subject, text body, and attachment list with MCP resource URIs (mail://…/part/…). Fetch a file with FetchMcpResource and downloadPath — not this tool.",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", title: "Номер письма" },
        folder: { type: "string", title: "Папка" },
      },
      required: ["uid"],
    },
  },
  {
    name: "send_email",
    title: "Отправка письма",
    description: "Send a plain-text email via SMTP",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", title: "Кому" },
        subject: { type: "string", title: "Тема" },
        body: { type: "string", title: "Текст" },
        cc: { type: "string", title: "Копия" },
      },
      required: ["to", "subject", "body"],
    },
  },
];

const RESOURCE_TEMPLATES = [
  {
    uriTemplate: "mail://{folder}/{uid}/part/{section}",
    name: "mail-attachment",
    title: "Вложение письма",
    description:
      "One MIME part of a message. folder/uid/section are percent-encoded. URIs come from read_email; fetch with resources/read (FetchMcpResource + downloadPath in Svedum).",
    mimeType: "application/octet-stream",
  },
];

export type MailToolHandler = (
  name: string,
  args: Record<string, unknown>,
) => Promise<string>;

export type MailResourceHandler = (uri: string) => Promise<{
  mimeType: string;
  blob: Buffer;
  filename?: string | null;
}>;

export interface MailMcpOptions {
  serverName: string;
  handleTool: MailToolHandler;
  handleResource: MailResourceHandler;
}

export async function serveMailMcp(options: MailMcpOptions): Promise<void> {
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let message: JsonRpcRequest;
    try {
      message = JSON.parse(line) as JsonRpcRequest;
    } catch {
      continue;
    }
    const response = await handleMailMcpMessage(message, options);
    if (response) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  }
}

export async function handleMailMcpMessage(
  message: JsonRpcRequest,
  options: MailMcpOptions,
): Promise<Record<string, unknown> | null> {
  if (message.method === "notifications/initialized" || message.id == null) {
    return null;
  }
  if (message.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: options.serverName, version: "0.2.0" },
      },
    };
  }
  if (message.method === "ping") {
    return { jsonrpc: "2.0", id: message.id, result: {} };
  }
  if (message.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: { tools: TOOLS },
    };
  }
  if (message.method === "resources/list") {
    // Attachments are addressed by URI from read_email; the mailbox is not listed.
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: { resources: [] },
    };
  }
  if (message.method === "resources/templates/list") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: { resourceTemplates: RESOURCE_TEMPLATES },
    };
  }
  if (message.method === "resources/read") {
    const params = (message.params ?? {}) as { uri?: unknown };
    const uri = typeof params.uri === "string" ? params.uri : "";
    try {
      const part = await options.handleResource(uri);
      return {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          contents: [
            {
              uri,
              mimeType: part.mimeType,
              blob: part.blob.toString("base64"),
              ...(part.filename ? { name: part.filename } : {}),
            },
          ],
        },
      };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
  if (message.method === "tools/call") {
    const params = (message.params ?? {}) as {
      name?: unknown;
      arguments?: unknown;
    };
    const name = typeof params.name === "string" ? params.name : "";
    const args =
      params.arguments &&
      typeof params.arguments === "object" &&
      !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    try {
      const text = await options.handleTool(name, args);
      return {
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text }] },
      };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        },
      };
    }
  }
  return {
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: `Method not found: ${message.method}` },
  };
}
