import { resolveMailAuth } from "./auth.js";
import { installLegacyCharsets } from "./charsets.js";
import {
  imapListFolders,
  imapReadPart,
  imapReadView,
  imapSearch,
} from "./imap.js";
import { serveMailMcp } from "./mcp.js";
import { renderMessageView, renderSearchHits } from "./mime.js";
import { resolveMailProvider } from "./providers.js";
import { smtpSend } from "./smtp.js";

export async function runMailImapMcp(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  installLegacyCharsets();
  const provider = resolveMailProvider(env);

  await serveMailMcp({
    serverName:
      provider.id === "custom" ? "mail-imap" : `${provider.id}-mail`,
    handleTool: async (name, args) => {
      const auth = await resolveMailAuth(env);
      if (name === "list_folders") {
        return (await imapListFolders(provider, auth)).join("\n");
      }
      if (name === "search_emails") {
        const hits = await imapSearch(provider, auth, {
          folder: stringArg(args.folder, "INBOX"),
          query: stringArg(args.query, ""),
          limit: Math.min(
            Math.max(Math.floor(numberArg(args.limit, 20)), 1),
            50,
          ),
        });
        return renderSearchHits(hits);
      }
      if (name === "read_email") {
        const view = await imapReadView(provider, auth, {
          folder: stringArg(args.folder, "INBOX"),
          uid: stringArg(args.uid, ""),
        });
        return renderMessageView(view);
      }
      if (name === "send_email") {
        await smtpSend({
          provider,
          auth,
          to: splitAddresses(stringArg(args.to, "")),
          cc: splitAddresses(stringArg(args.cc, "")),
          subject: stringArg(args.subject, ""),
          body: stringArg(args.body, ""),
        });
        return "sent";
      }
      throw new Error(`Unknown tool: ${name}`);
    },
    handleResource: async (uri) => {
      const auth = await resolveMailAuth(env);
      const part = await imapReadPart(provider, auth, uri);
      return {
        mimeType: part.mimeType,
        blob: part.bytes,
        filename: part.filename,
      };
    },
  });
}

function stringArg(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function numberArg(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function splitAddresses(value: string): string[] {
  return value
    .split(/[,;]/u)
    .map((part) => part.trim())
    .filter(Boolean);
}
