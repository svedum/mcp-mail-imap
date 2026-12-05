import PostalMime, { type Address, type Attachment } from "postal-mime";
import type { ImapMessageView } from "./imap.js";

/** Body cap for one `read_email` result; the host spills longer output anyway. */
export const MAX_BODY_CHARS = 50_000;

/**
 * Raw RFC 822 bytes → text the model can read: decoded headers, the plain
 * text body (derived from HTML when there is no text part), and attachment
 * names instead of their base64.
 */
/** Adjacent base64 encoded-words of one charset, separated by folding space. */
const SPLIT_B_WORDS_RE =
  /=\?([^?\s]+)\?[Bb]\?([A-Za-z0-9+/=]*)\?=(?:[ \t]*(?:\r?\n)?[ \t]+=\?\1\?[Bb]\?[A-Za-z0-9+/=]*\?=)+/g;

/**
 * Some senders cut a multi-byte character between two `=?UTF-8?B?…?=` words
 * (RFC 2047 forbids it); postal-mime decodes each word alone and shows U+FFFD.
 * Joining the bytes of adjacent words of one charset in the header block
 * first keeps the character whole.
 */
export function joinSplitEncodedWords(raw: Uint8Array): Uint8Array {
  const text = Buffer.from(raw).toString("latin1");
  const headerEnd = text.search(/\r?\n\r?\n/u);
  const head = headerEnd < 0 ? text : text.slice(0, headerEnd);
  const joined = head.replace(SPLIT_B_WORDS_RE, (run, charset: string) => {
    const bytes = Buffer.concat(
      [...run.matchAll(/=\?[^?\s]+\?[Bb]\?([A-Za-z0-9+/=]*)\?=/g)].map((word) =>
        Buffer.from(word[1] ?? "", "base64"),
      ),
    );
    return `=?${charset}?B?${bytes.toString("base64")}?=`;
  });
  if (joined === head) return raw;
  return Buffer.from(
    joined + (headerEnd < 0 ? "" : text.slice(headerEnd)),
    "latin1",
  );
}

export async function renderEmail(
  raw: Uint8Array,
  maxBodyChars = MAX_BODY_CHARS,
): Promise<string> {
  const email = await PostalMime.parse(joinSplitEncodedWords(raw), {
    attachmentEncoding: "arraybuffer",
  });
  const lines = [
    headerLine("From", email.from ? [email.from] : []),
    headerLine("To", email.to ?? []),
    headerLine("Cc", email.cc ?? []),
    email.date ? `Date: ${email.date}` : "",
    `Subject: ${email.subject ?? ""}`,
    attachmentsLine(email.attachments),
  ].filter(Boolean);
  const body = (email.text?.trim() || htmlToText(email.html ?? "")).trim();
  const cut =
    body.length > maxBodyChars
      ? `${body.slice(0, maxBodyChars)}\n\n[… ${body.length - maxBodyChars} more characters]`
      : body;
  return `${lines.join("\n")}\n\n${cut}`;
}

/**
 * `read_email` from BODYSTRUCTURE: headers via postal-mime, body text from the
 * fetched text part, attachments as names + MCP resource URIs (no file bytes).
 */
export async function renderMessageView(
  view: ImapMessageView,
  maxBodyChars = MAX_BODY_CHARS,
): Promise<string> {
  const email = await PostalMime.parse(
    joinSplitEncodedWords(
      Buffer.concat([Buffer.from(view.header), Buffer.from("\r\n")]),
    ),
  );
  const lines = [
    headerLine("From", email.from ? [email.from] : []),
    headerLine("To", email.to ?? []),
    headerLine("Cc", email.cc ?? []),
    email.date ? `Date: ${email.date}` : "",
    `Subject: ${email.subject ?? ""}`,
    attachmentRefsLine(view.attachments),
  ].filter(Boolean);
  const rawBody =
    view.bodyMimeType === "text/html"
      ? htmlToText(view.bodyText)
      : view.bodyText;
  const body = rawBody.trim();
  const cut =
    body.length > maxBodyChars
      ? `${body.slice(0, maxBodyChars)}\n\n[… ${body.length - maxBodyChars} more characters]`
      : body;
  return `${lines.join("\n")}\n\n${cut}`;
}

function attachmentRefsLine(
  attachments: ImapMessageView["attachments"],
): string {
  if (attachments.length === 0) return "";
  const listed = attachments.map((attachment) => {
    const name = attachment.filename ?? "(no name)";
    const inline = attachment.disposition === "inline" ? ", inline" : "";
    return `${name} (${attachment.mimeType}, ${formatSize(attachment.size)}${inline}) <${attachment.uri}>`;
  });
  return `Attachments: ${listed.join("; ")}`;
}

/** Search result for the model: one line per message, newest first. */
export async function renderSearchHits(
  hits: ReadonlyArray<{ uid: string; unread: boolean; header: Uint8Array }>,
): Promise<string> {
  if (hits.length === 0) return "No messages found.";
  const rows = await Promise.all(
    hits.map(async (hit) => {
      // A header block alone is a valid message with an empty body.
      const email = await PostalMime.parse(
        joinSplitEncodedWords(
          Buffer.concat([Buffer.from(hit.header), Buffer.from("\r\n")]),
        ),
      );
      return [
        hit.uid,
        email.date ?? "",
        email.from ? formatAddress(email.from) : "",
        email.subject ?? "",
        hit.unread ? "unread" : "",
      ].join(" | ");
    }),
  );
  return ["uid | date | from | subject | status", ...rows].join("\n");
}

function headerLine(name: string, addresses: Address[]): string {
  if (addresses.length === 0) return "";
  return `${name}: ${addresses.map(formatAddress).join(", ")}`;
}

function formatAddress(address: Address): string {
  if (address.group) {
    return `${address.name}: ${address.group.map(formatAddress).join(", ")};`;
  }
  return address.name
    ? `${address.name} <${address.address}>`
    : address.address;
}

function attachmentsLine(attachments: Attachment[]): string {
  const files = attachments.filter(
    (attachment) => attachment.disposition !== "inline" || attachment.filename,
  );
  if (files.length === 0) return "";
  const listed = files.map((attachment) => {
    const size = byteSize(attachment.content);
    return `${attachment.filename ?? "(no name)"} (${attachment.mimeType}, ${formatSize(size)})`;
  });
  return `Attachments: ${listed.join("; ")}`;
}

function byteSize(content: Attachment["content"]): number {
  if (typeof content === "string") return Buffer.byteLength(content);
  return content.byteLength;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  laquo: "«",
  raquo: "»",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  rub: "₽",
};

/** HTML-only mail: block tags become line breaks, links keep their URL. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(
      /<a\b[^>]*\bhref\s*=\s*["']?([^"'\s>]+)[^>]*>([\s\S]*?)<\/a\s*>/giu,
      (_, href: string, label: string) =>
        label.includes(href) ? label : `${label} (${href})`,
    )
    .replace(/<br\b[^>]*>/giu, "\n")
    .replace(/<li\b[^>]*>/giu, "\n• ")
    .replace(
      /<\/?(p|div|tr|table|h[1-6]|ul|ol|blockquote|section|article)\b[^>]*>/giu,
      "\n\n",
    )
    .replace(/<\/(td|th)\s*>/giu, " ")
    .replace(/<[^>]+>/gu, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (entity, code: string) => {
      if (code[0] === "#") {
        const point =
          code[1]?.toLowerCase() === "x"
            ? Number.parseInt(code.slice(2), 16)
            : Number.parseInt(code.slice(1), 10);
        return point >= 0 && point <= 0x10ffff
          ? String.fromCodePoint(point)
          : entity;
      }
      return NAMED_ENTITIES[code.toLowerCase()] ?? entity;
    })
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n[ \t]+/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}
