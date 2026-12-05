/**
 * IMAP BODYSTRUCTURE → MIME parts with section numbers (RFC 3501).
 * Multipart containers are walked; leaf parts get section ids like "1.2".
 */

export interface MimePartInfo {
  section: string;
  mimeType: string;
  /** Transfer encoding on the wire (BASE64, QUOTED-PRINTABLE, 7BIT…). */
  encoding: string;
  /** Encoded size in octets from BODYSTRUCTURE (before CTE decode). */
  size: number;
  /** Content-Type charset from BODYSTRUCTURE params; null → utf-8. */
  charset: string | null;
  filename: string | null;
  disposition: "attachment" | "inline" | null;
  /** true for text/plain or text/html that is not an attachment. */
  isBodyText: boolean;
}

export interface ParsedBodystructure {
  parts: MimePartInfo[];
}

/** Hard cap for one MIME part fetch (stdio MCP returns base64 in one JSON). */
export const IMAP_PART_MAX_BYTES = 100 * 1024 * 1024;

/** `mail://{folder}/{uid}/part/{section}` — folder/uid/section are percent-encoded. */
export function attachmentUri(
  folder: string,
  uid: string,
  section: string,
): string {
  return `mail://${encodeURIComponent(folder)}/${encodeURIComponent(uid)}/part/${encodeURIComponent(section)}`;
}

export function parseAttachmentUri(uri: string): {
  folder: string;
  uid: string;
  section: string;
} {
  const match =
    /^mail:\/\/([^/]+)\/([^/]+)\/part\/(.+)$/u.exec(uri.trim()) ?? null;
  if (!match?.[1] || !match[2] || !match[3]) {
    throw new Error(
      `Mail attachment URI must be mail://{folder}/{uid}/part/{section}, got ${JSON.stringify(uri)}`,
    );
  }
  const folder = decodeURIComponent(match[1]);
  const uid = decodeURIComponent(match[2]);
  const section = decodeURIComponent(match[3]);
  if (!/^\d+$/u.test(uid)) {
    throw new Error(`IMAP UID must be a number, got ${JSON.stringify(uid)}`);
  }
  if (!/^\d+(?:\.\d+)*$/u.test(section)) {
    throw new Error(
      `IMAP section must be like 1 or 2.1, got ${JSON.stringify(section)}`,
    );
  }
  return { folder, uid, section };
}

/**
 * Parse the S-expression after BODYSTRUCTURE in a FETCH response.
 * Accepts the raw FETCH payload or a standalone structure string.
 */
export function parseBodystructure(raw: string): ParsedBodystructure {
  const expr = extractBodystructureExpr(raw);
  const { value, rest } = readValue(expr, 0);
  if (rest < expr.length && expr.slice(rest).trim()) {
    // Trailing FETCH fields after the structure are fine; readValue stops at end of list.
  }
  if (!Array.isArray(value)) {
    throw new Error("BODYSTRUCTURE root must be a list");
  }
  const parts: MimePartInfo[] = [];
  walkPart(value, "", parts);
  return { parts };
}

export function findBodyTextPart(
  parts: readonly MimePartInfo[],
): MimePartInfo | null {
  return (
    parts.find((part) => part.isBodyText && part.mimeType === "text/plain") ??
    parts.find((part) => part.isBodyText && part.mimeType === "text/html") ??
    null
  );
}

export function listDownloadableParts(
  parts: readonly MimePartInfo[],
): MimePartInfo[] {
  return parts.filter((part) => {
    if (part.isBodyText) return false;
    if (part.disposition === "attachment") return true;
    if (part.filename) return true;
    if (part.mimeType === "message/rfc822") return true;
    if (
      !part.mimeType.startsWith("text/") &&
      !part.mimeType.startsWith("multipart/")
    ) {
      return true;
    }
    return false;
  });
}

function extractBodystructureExpr(raw: string): string {
  const marker = /\bBODYSTRUCTURE\s+/iu.exec(raw);
  if (!marker || marker.index == null) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("(")) return trimmed;
    throw new Error("No BODYSTRUCTURE in FETCH response");
  }
  return raw.slice(marker.index + marker[0].length).trim();
}

function walkPart(node: unknown, section: string, out: MimePartInfo[]): void {
  if (!Array.isArray(node) || node.length === 0) return;
  if (isMultipart(node)) {
    const childCount = multipartChildCount(node);
    for (let i = 0; i < childCount; i += 1) {
      const child = node[i];
      const childSection = section ? `${section}.${i + 1}` : String(i + 1);
      walkPart(child, childSection, out);
    }
    return;
  }
  const info = readOnePart(node, section || "1");
  if (info) out.push(info);
}

function isMultipart(node: unknown[]): boolean {
  // Multipart: one or more body lists, then a string subtype (e.g. "MIXED").
  return typeof node[0] !== "string" && Array.isArray(node[0]);
}

function multipartChildCount(node: unknown[]): number {
  let count = 0;
  for (const item of node) {
    if (Array.isArray(item)) count += 1;
    else break;
  }
  return count;
}

function readOnePart(node: unknown[], section: string): MimePartInfo | null {
  if (typeof node[0] !== "string" || typeof node[1] !== "string") return null;
  const type = node[0].toLowerCase();
  const subtype = node[1].toLowerCase();
  const mimeType = `${type}/${subtype}`;
  const params = paramMap(node[2]);
  const encoding = typeof node[5] === "string" ? node[5].toUpperCase() : "7BIT";
  const size = typeof node[6] === "number" ? node[6] : 0;

  // body-ext after fields (+ lines for text/message): md5, disposition, …
  let extIndex = 7;
  if (type === "text") extIndex = 8;
  else if (type === "message" && subtype === "rfc822") {
    // media-message: fields + envelope + body + lines (+ ext)
    extIndex = 10;
  }

  const dispositionNode = node[extIndex + 1];
  const disposition = readDisposition(dispositionNode);
  const filename =
    disposition.filename ??
    decodeParam(params.name) ??
    decodeParam(params.filename) ??
    null;
  const charset = params.charset?.trim() ? params.charset.trim() : null;

  const isAttachment = disposition.kind === "attachment";
  const isBodyText =
    (mimeType === "text/plain" || mimeType === "text/html") && !isAttachment;

  return {
    section,
    mimeType,
    encoding,
    size,
    charset,
    filename,
    disposition: disposition.kind,
    isBodyText,
  };
}

function readDisposition(node: unknown): {
  kind: "attachment" | "inline" | null;
  filename: string | null;
} {
  if (!Array.isArray(node) || typeof node[0] !== "string") {
    return { kind: null, filename: null };
  }
  const kindRaw = node[0].toLowerCase();
  const kind =
    kindRaw === "attachment" || kindRaw === "inline" ? kindRaw : null;
  const params = paramMap(node[1]);
  return {
    kind,
    filename: decodeParam(params.filename) ?? decodeParam(params.name) ?? null,
  };
}

function paramMap(node: unknown): Record<string, string> {
  if (!Array.isArray(node)) return {};
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < node.length; i += 2) {
    const key = node[i];
    const value = node[i + 1];
    if (typeof key === "string" && typeof value === "string") {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

/** RFC 2047 encoded-word or RFC 2231 `charset''data`; plain ASCII as is. */
export function decodeParam(value: string | undefined): string | null {
  if (!value) return null;
  const rfc2231 = /^([^']*)'[^']*'(.*)$/u.exec(value);
  if (rfc2231?.[2]) {
    try {
      return decodeURIComponent(rfc2231[2].replace(/\+/gu, "%20"));
    } catch {
      return rfc2231[2];
    }
  }
  if (!/=\?[^?]+\?[BQbq]\?[^?]*\?=/u.test(value)) return value;
  return value.replace(
    /=\?([^?]+)\?([BQbq])\?([^?]*)\?=/gu,
    (_full, charset: string, enc: string, data: string) => {
      try {
        const bytes =
          enc.toUpperCase() === "B"
            ? Buffer.from(data, "base64")
            : decodeQuotedPrintable(Buffer.from(data, "latin1"));
        return bytes.toString(
          charset.toLowerCase() === "utf-8" || charset.toLowerCase() === "utf8"
            ? "utf8"
            : "utf8",
        );
      } catch {
        return data;
      }
    },
  );
}

export function decodeTransferEncoding(
  raw: Uint8Array,
  encoding: string,
): Buffer {
  const enc = encoding.trim().toUpperCase();
  const asLatin1 = Buffer.from(raw);
  if (enc === "BASE64") {
    return Buffer.from(
      asLatin1.toString("latin1").replace(/\s+/gu, ""),
      "base64",
    );
  }
  if (enc === "QUOTED-PRINTABLE") {
    return decodeQuotedPrintable(asLatin1);
  }
  return asLatin1;
}

/**
 * Decode CTE-cleared text bytes with the part charset (aliases via
 * `installLegacyCharsets`). Missing/unknown label → utf-8.
 */
export function decodeMimeText(
  bytes: Uint8Array,
  charset: string | null,
): string {
  const label = charset?.trim() || "utf-8";
  try {
    return new TextDecoder(
      label as ConstructorParameters<typeof TextDecoder>[0],
    ).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function decodeQuotedPrintable(raw: Buffer): Buffer {
  const text = raw.toString("latin1").replace(/=\r?\n/gu, "");
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "=" && i + 2 < text.length) {
      const hex = text.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/u.test(hex)) {
        out.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out.push(text.charCodeAt(i));
  }
  return Buffer.from(out);
}

type Atom = string | number | null | Atom[];

function readValue(
  input: string,
  start: number,
): { value: Atom; rest: number } {
  let i = skipWs(input, start);
  if (i >= input.length) throw new Error("Unexpected end of BODYSTRUCTURE");
  const ch = input[i];
  if (ch === "(") {
    const list: Atom[] = [];
    i += 1;
    for (;;) {
      i = skipWs(input, i);
      if (i >= input.length) throw new Error("Unclosed list in BODYSTRUCTURE");
      if (input[i] === ")") return { value: list, rest: i + 1 };
      const next = readValue(input, i);
      list.push(next.value);
      i = next.rest;
    }
  }
  if (ch === '"') {
    let out = "";
    i += 1;
    while (i < input.length) {
      if (input[i] === "\\") {
        i += 1;
        if (i >= input.length) break;
        out += input[i];
        i += 1;
        continue;
      }
      if (input[i] === '"') return { value: out, rest: i + 1 };
      out += input[i];
      i += 1;
    }
    throw new Error("Unclosed string in BODYSTRUCTURE");
  }
  if (/^[Nn]/u.test(input.slice(i, i + 3)) && /^NIL\b/iu.test(input.slice(i))) {
    return { value: null, rest: i + 3 };
  }
  if (ch && /[-0-9]/u.test(ch)) {
    const match = /^-?\d+/u.exec(input.slice(i));
    if (!match) throw new Error(`Bad number in BODYSTRUCTURE at ${i}`);
    return { value: Number(match[0]), rest: i + match[0].length };
  }
  // Rare atom without quotes (subtype sometimes).
  const atom = /^[^\s()]+/u.exec(input.slice(i));
  if (!atom) throw new Error(`Bad token in BODYSTRUCTURE at ${i}`);
  return { value: atom[0], rest: i + atom[0].length };
}

function skipWs(input: string, start: number): number {
  let i = start;
  while (i < input.length && /\s/u.test(input[i] ?? "")) i += 1;
  return i;
}
