import type { Socket } from "node:net";
import { connect } from "node:tls";
import {
  attachmentUri,
  decodeMimeText,
  decodeTransferEncoding,
  findBodyTextPart,
  IMAP_PART_MAX_BYTES,
  listDownloadableParts,
  type MimePartInfo,
  parseAttachmentUri,
  parseBodystructure,
} from "./bodystructure.js";
import {
  encodePlainAuth,
  encodeXoauth2,
  type MailAuth,
  type MailProvider,
} from "./providers.js";

export async function imapListFolders(
  provider: MailProvider,
  auth: MailAuth,
): Promise<string[]> {
  return withImap(provider, auth, async (session) => {
    return parseListResponse(await session.command("LIST", '"" "*"'));
  });
}

/** Folder names from `* LIST` lines, decoded from modified UTF-7. */
export function parseListResponse(raw: string): string[] {
  const folders: string[] = [];
  for (const line of raw.split("\r\n")) {
    const match = line.match(
      /^\* LIST \([^)]*\) (?:"(?:[^"\\]|\\.)*"|NIL) (.+)$/iu,
    );
    if (match?.[1]) {
      folders.push(decodeMailboxName(unquote(match[1])));
    }
  }
  return folders;
}

/** The `limit` highest UIDs of a SEARCH response, newest first. */
export function newestUids(raw: string, limit: number): string[] {
  const uids: number[] = [];
  for (const line of raw.split("\r\n")) {
    if (!line.startsWith("* SEARCH")) continue;
    for (const token of line.slice(8).trim().split(/\s+/u)) {
      if (/^\d+$/u.test(token)) uids.push(Number(token));
    }
  }
  // RFC 3501 does not order SEARCH results.
  uids.sort((a, b) => a - b);
  return uids.slice(-limit).reverse().map(String);
}

/** Newest-first search hit; `header` is the raw FROM/SUBJECT/DATE block. */
export interface ImapSearchHit {
  uid: string;
  unread: boolean;
  header: Uint8Array;
}

const SEARCH_HEADER_FIELDS = "BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)]";

export async function imapSearch(
  provider: MailProvider,
  auth: MailAuth,
  options: { folder: string; query: string; limit: number },
): Promise<ImapSearchHit[]> {
  return withImap(provider, auth, async (session) => {
    await session.command("EXAMINE", mailboxArg(options.folder));
    const needle = options.query.trim();
    // Non-ASCII cannot go in a quoted string: send the query as a literal.
    const raw = needle
      ? await session.command("UID SEARCH", "CHARSET UTF-8 TEXT", {
          literal: needle,
        })
      : await session.command("UID SEARCH", "ALL");
    const newest = newestUids(raw, options.limit);
    if (newest.length === 0) return [];
    const fetched = parseFetchResponses(
      await session.command(
        "UID FETCH",
        `${newest.join(",")} (UID FLAGS ${SEARCH_HEADER_FIELDS})`,
      ),
    );
    const byUid = new Map(fetched.map((item) => [item.uid, item]));
    return newest.flatMap((uid) => {
      const item = byUid.get(uid);
      if (!item) return [];
      return [
        {
          uid,
          unread: !/\\Seen\b/iu.test(item.flags),
          header: Buffer.from(item.literals[0] ?? "", "latin1"),
        },
      ];
    });
  });
}

/** @deprecated Kept for tests that exercise full-message FETCH. */
export const IMAP_READ_MAX_BYTES = 8 * 1024 * 1024;

export interface ImapReadResult {
  /** Raw RFC 822 bytes, cut at the cap when `truncated`. */
  raw: Uint8Array;
  /** Full size the server reports (RFC822.SIZE). */
  size: number;
  truncated: boolean;
}

export interface ImapAttachmentRef {
  section: string;
  filename: string | null;
  mimeType: string;
  size: number;
  disposition: "attachment" | "inline" | null;
  uri: string;
}

/** Headers + body text + attachment refs; bodies of files are not fetched. */
export interface ImapMessageView {
  folder: string;
  uid: string;
  header: Uint8Array;
  bodyText: string;
  bodyMimeType: string | null;
  attachments: ImapAttachmentRef[];
  parts: MimePartInfo[];
}

export interface ImapPartBytes {
  mimeType: string;
  filename: string | null;
  bytes: Buffer;
}

/** Structured read: BODYSTRUCTURE + header + one text part (ADR 0412). */
export async function imapReadView(
  provider: MailProvider,
  auth: MailAuth,
  options: { folder: string; uid: string },
): Promise<ImapMessageView> {
  if (!/^\d+$/u.test(options.uid)) {
    throw new Error(
      `IMAP UID must be a number, got ${JSON.stringify(options.uid)}`,
    );
  }
  return withImap(provider, auth, (session) =>
    readImapMessageView(session, options.folder, options.uid),
  );
}

/** One MIME part by URI `mail://{folder}/{uid}/part/{section}`. */
export async function imapReadPart(
  provider: MailProvider,
  auth: MailAuth,
  uri: string,
): Promise<ImapPartBytes> {
  const { folder, uid, section } = parseAttachmentUri(uri);
  return withImap(provider, auth, (session) =>
    readImapPart(session, folder, uid, section),
  );
}

/** Raw RFC 822 bytes of one message; used by legacy tests. */
export async function imapRead(
  provider: MailProvider,
  auth: MailAuth,
  options: { folder: string; uid: string },
): Promise<ImapReadResult> {
  if (!/^\d+$/u.test(options.uid)) {
    throw new Error(
      `IMAP UID must be a number, got ${JSON.stringify(options.uid)}`,
    );
  }
  return withImap(provider, auth, (session) =>
    readImapMessage(session, options.folder, options.uid),
  );
}

/**
 * Size first, then the bytes: a 50 MB letter with attachments would sit in
 * memory several times over (wire string, Buffer, decoded parts). Past the
 * cap only a partial `BODY.PEEK[]<0.N>` is fetched.
 */
export async function readImapMessage(
  session: ImapSession,
  folder: string,
  uid: string,
  maxBytes = IMAP_READ_MAX_BYTES,
): Promise<ImapReadResult> {
  await session.command("EXAMINE", mailboxArg(folder));
  const sized = await session.command("UID FETCH", `${uid} (RFC822.SIZE)`);
  const sizeMatch = /\bRFC822\.SIZE (\d+)/u.exec(sized);
  if (!sizeMatch?.[1]) {
    throw new Error(`No message with UID ${uid} in ${folder}`);
  }
  const size = Number(sizeMatch[1]);
  const truncated = size > maxBytes;
  const raw = await session.command(
    "UID FETCH",
    `${uid} (BODY.PEEK[]${truncated ? `<0.${maxBytes}>` : ""})`,
  );
  const literal = extractImapLiteral(raw, "BODY[]");
  if (literal === null) {
    throw new Error(`No message with UID ${uid} in ${folder}`);
  }
  return { raw: Buffer.from(literal, "latin1"), size, truncated };
}

export async function readImapMessageView(
  session: ImapSession,
  folder: string,
  uid: string,
): Promise<ImapMessageView> {
  await session.command("EXAMINE", mailboxArg(folder));
  const meta = await session.command(
    "UID FETCH",
    `${uid} (BODYSTRUCTURE BODY.PEEK[HEADER])`,
  );
  const headerLiteral = extractImapLiteral(meta, "BODY[HEADER]");
  if (headerLiteral === null) {
    throw new Error(`No message with UID ${uid} in ${folder}`);
  }
  const { parts } = parseBodystructure(meta);
  const textPart = findBodyTextPart(parts);
  let bodyText = "";
  let bodyMimeType: string | null = null;
  if (textPart) {
    const partRaw = await fetchPartLiteral(session, uid, textPart.section);
    const decoded = decodeTransferEncoding(partRaw, textPart.encoding);
    bodyMimeType = textPart.mimeType;
    bodyText = decodeMimeText(decoded, textPart.charset);
  }
  const attachments = listDownloadableParts(parts).map((part) => ({
    section: part.section,
    filename: part.filename,
    mimeType: part.mimeType,
    size: part.size,
    disposition: part.disposition,
    uri: attachmentUri(folder, uid, part.section),
  }));
  return {
    folder,
    uid,
    header: Buffer.from(headerLiteral, "latin1"),
    bodyText,
    bodyMimeType,
    attachments,
    parts,
  };
}

export async function readImapPart(
  session: ImapSession,
  folder: string,
  uid: string,
  section: string,
  maxBytes = IMAP_PART_MAX_BYTES,
): Promise<ImapPartBytes> {
  await session.command("EXAMINE", mailboxArg(folder));
  const meta = await session.command("UID FETCH", `${uid} (BODYSTRUCTURE)`);
  const { parts } = parseBodystructure(meta);
  const part = parts.find((item) => item.section === section);
  if (!part) {
    throw new Error(
      `No MIME part ${section} in UID ${uid} (${folder}); call read_email for URIs`,
    );
  }
  if (part.size > maxBytes) {
    throw new Error(
      `Attachment is ${formatPartMegabytes(part.size)}; limit is ${formatPartMegabytes(maxBytes)}`,
    );
  }
  const literal = await fetchPartLiteral(session, uid, section);
  if (literal.byteLength > maxBytes) {
    throw new Error(
      `Attachment wire size is ${formatPartMegabytes(literal.byteLength)}; limit is ${formatPartMegabytes(maxBytes)}`,
    );
  }
  return {
    mimeType: part.mimeType,
    filename: part.filename,
    bytes: decodeTransferEncoding(literal, part.encoding),
  };
}

async function fetchPartLiteral(
  session: ImapSession,
  uid: string,
  section: string,
): Promise<Buffer> {
  const raw = await session.command(
    "UID FETCH",
    `${uid} (BODY.PEEK[${section}])`,
  );
  const literal =
    extractImapLiteral(raw, `BODY[${section}]`) ??
    extractImapLiteral(raw, `BODY.PEEK[${section}]`);
  if (literal === null) {
    throw new Error(`No BODY[${section}] for UID ${uid}`);
  }
  return Buffer.from(literal, "latin1");
}

function formatPartMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function withImap<T>(
  provider: MailProvider,
  auth: MailAuth,
  fn: (session: ImapSession) => Promise<T>,
): Promise<T> {
  const session = await ImapSession.connect(
    provider.imapHost,
    provider.imapPort,
  );
  try {
    try {
      if (auth.method === "xoauth2") {
        const token = encodeXoauth2(auth.email, auth.accessToken);
        await session.command("AUTHENTICATE", `XOAUTH2 ${token}`);
      } else {
        const token = encodePlainAuth(auth.user, auth.password);
        await session.command("AUTHENTICATE", `PLAIN ${token}`);
      }
    } catch {
      throw new Error(
        auth.method === "xoauth2"
          ? "IMAP XOAUTH2 authentication failed"
          : "IMAP PLAIN authentication failed",
      );
    }
    return await fn(session);
  } finally {
    await session.close();
  }
}

/** No byte from the server for this long fails the pending command. */
const IMAP_IDLE_TIMEOUT_MS = 60_000;

/**
 * One IMAP connection. The wire is read as latin1 — one char per byte — so
 * literal sizes are byte counts and 8-bit message bodies survive intact.
 */
export class ImapSession {
  private buffer = "";
  private tag = 0;
  /** Set once the socket ended or failed; pending and later reads reject. */
  private failure: Error | null = null;
  private readonly waiters = new Set<(error: Error) => void>();

  private constructor(
    private readonly socket: Socket,
    idleTimeoutMs: number,
  ) {
    const fail = (error: Error) => {
      this.failure ??= error;
      for (const waiter of this.waiters) waiter(this.failure);
      this.waiters.clear();
    };
    socket.on("error", fail);
    socket.on("end", () => fail(new Error("IMAP connection closed")));
    socket.on("close", () => fail(new Error("IMAP connection closed")));
    socket.setTimeout(idleTimeoutMs, () => {
      fail(new Error(`IMAP server timed out after ${idleTimeoutMs}ms`));
      socket.destroy();
    });
  }

  static async connect(host: string, port: number): Promise<ImapSession> {
    const socket = await new Promise<Socket>((resolve, reject) => {
      const tls = connect({ host, port, servername: host }, () => {
        tls.off("error", reject);
        resolve(tls);
      });
      tls.once("error", reject);
    });
    return ImapSession.attach(socket);
  }

  /** Wrap a connected socket and wait for the server greeting. */
  static async attach(
    socket: Socket,
    options: { idleTimeoutMs?: number } = {},
  ): Promise<ImapSession> {
    const session = new ImapSession(
      socket,
      options.idleTimeoutMs ?? IMAP_IDLE_TIMEOUT_MS,
    );
    try {
      const greeting = await session.readUntil((buffer) => {
        const end = buffer.indexOf("\r\n");
        return end < 0 ? -1 : end + 2;
      });
      if (!/^\* (OK|PREAUTH)/u.test(greeting)) {
        throw new Error(`IMAP greeting rejected: ${greeting.trim()}`);
      }
      return session;
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  /**
   * Send a command; resolve with its full response, reject on NO/BAD.
   * A `{ literal }` argument goes as an IMAP literal: `{n}`, wait for the
   * server's `+`, then the UTF-8 bytes.
   */
  async command(name: string, ...args: ImapArg[]): Promise<string> {
    this.tag += 1;
    const tag = `A${this.tag}`;
    const chunks = commandChunks(`${tag} ${name}`, args);
    this.socket.write(chunks.shift() ?? "");
    let response = "";
    for (;;) {
      const part = await this.readUntil((buffer) =>
        taggedResponseEnd(buffer, tag),
      );
      response += part;
      if (!isContinuation(part)) break;
      // The next literal, or — XOAUTH2 reports a bad token as a `+`
      // challenge — an empty line that lets the server finish with a NO.
      this.socket.write(chunks.shift() ?? "\r\n");
    }
    const status = response.slice(response.lastIndexOf(`${tag} `));
    if (!status.startsWith(`${tag} OK`)) {
      throw new Error(
        `IMAP ${name} failed: ${status.slice(tag.length).trim()}`,
      );
    }
    return response;
  }

  async close(): Promise<void> {
    if (!this.failure) {
      try {
        await this.command("LOGOUT");
      } catch {
        // ignore
      }
    }
    this.socket.destroy();
  }

  /** Resolve with the buffer up to `end(buffer)`; keep the rest for later. */
  private readUntil(end: (buffer: string) => number): Promise<string> {
    return new Promise((resolve, reject) => {
      const settle = () => {
        this.socket.off("data", onData);
        this.waiters.delete(onFailure);
      };
      const check = () => {
        const at = end(this.buffer);
        if (at < 0) return false;
        const current = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at);
        settle();
        resolve(current);
        return true;
      };
      const onData = (chunk: Buffer) => {
        this.buffer += chunk.toString("latin1");
        check();
      };
      const onFailure = (error: Error) => {
        settle();
        reject(error);
      };
      if (check()) return;
      if (this.failure) {
        reject(this.failure);
        return;
      }
      this.socket.on("data", onData);
      this.waiters.add(onFailure);
    });
  }
}

export type ImapArg = string | { literal: string };

/**
 * Wire chunks of one command: each chunk but the last ends with `{n}\r\n`
 * and waits for a `+` continuation before the next one is sent.
 */
export function commandChunks(
  head: string,
  args: readonly ImapArg[],
): Buffer[] {
  const chunks: Buffer[] = [];
  let pending: Buffer[] = [Buffer.from(head)];
  for (const arg of args) {
    if (typeof arg === "string") {
      pending.push(Buffer.from(` ${arg}`));
      continue;
    }
    const bytes = Buffer.from(arg.literal, "utf8");
    pending.push(Buffer.from(` {${bytes.length}}\r\n`));
    chunks.push(Buffer.concat(pending));
    pending = [bytes];
  }
  pending.push(Buffer.from("\r\n"));
  chunks.push(Buffer.concat(pending));
  return chunks;
}

/** One `* n FETCH (…)` item: its UID, FLAGS, and literal payloads in order. */
export interface FetchItem {
  uid: string;
  flags: string;
  literals: string[];
}

/** Split a FETCH response into items, reading literals by byte length. */
export function parseFetchResponses(raw: string): FetchItem[] {
  const items: FetchItem[] = [];
  let pos = 0;
  while (pos < raw.length) {
    const eol = raw.indexOf("\r\n", pos);
    if (eol < 0) break;
    let meta = raw.slice(pos, eol);
    pos = eol + 2;
    if (!/^\* \d+ FETCH /u.test(meta)) continue;
    const literals: string[] = [];
    for (;;) {
      const literal = /\{(\d+)\}$/u.exec(meta);
      if (!literal?.[1]) break;
      const size = Number(literal[1]);
      literals.push(raw.slice(pos, pos + size));
      pos += size;
      const next = raw.indexOf("\r\n", pos);
      if (next < 0) break;
      meta += raw.slice(pos, next);
      pos = next + 2;
    }
    const uid = /\bUID (\d+)/u.exec(meta)?.[1];
    if (!uid) continue;
    items.push({
      uid,
      flags: /\bFLAGS \(([^)]*)\)/u.exec(meta)?.[1] ?? "",
      literals,
    });
  }
  return items;
}

/**
 * Index just past the tagged completion line of `tag` (or a `+` continuation
 * request), or -1 while the response is incomplete. Literal payloads
 * (`{n}` + n bytes) are skipped, so a message line that happens to start with
 * the tag does not end the read.
 */
export function taggedResponseEnd(buffer: string, tag: string): number {
  let pos = 0;
  while (pos < buffer.length) {
    const eol = buffer.indexOf("\r\n", pos);
    if (eol < 0) return -1;
    const line = buffer.slice(pos, eol);
    const literal = /\{(\d+)\}$/u.exec(line);
    if (literal?.[1]) {
      pos = eol + 2 + Number(literal[1]);
      continue;
    }
    if (line.startsWith(`${tag} `) || line.startsWith("+")) return eol + 2;
    pos = eol + 2;
  }
  return -1;
}

/** Quoted mailbox argument: modified UTF-7, then IMAP quoted string. */
function mailboxArg(name: string): string {
  const encoded = encodeMailboxName(name);
  return `"${encoded.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(.)/gu, "$1");
  }
  return value;
}

/**
 * RFC 3501 §5.1.3 mailbox name: printable ASCII as is, `&` as `&-`, other
 * runs as `&` + base64 (`,` for `/`, no padding) of UTF-16BE + `-`. Control
 * characters are refused: a CR/LF would end the command on the wire.
 */
export function encodeMailboxName(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to refuse them.
  if (/[\u0000-\u001f\u007f]/u.test(name)) {
    throw new Error(
      `IMAP folder name must not contain control characters: ${JSON.stringify(name)}`,
    );
  }
  return name.replace(/&|[^\u0020-\u007e]+/gu, (run) => {
    if (run === "&") return "&-";
    const bytes = Buffer.alloc(run.length * 2);
    for (let i = 0; i < run.length; i += 1) {
      bytes.writeUInt16BE(run.charCodeAt(i), i * 2);
    }
    return `&${bytes.toString("base64").replace(/=+$/u, "").replaceAll("/", ",")}-`;
  });
}

/** Inverse of `encodeMailboxName`; malformed runs stay as received. */
export function decodeMailboxName(name: string): string {
  return name.replace(/&([A-Za-z0-9+,]*)-/gu, (run, encoded: string) => {
    if (encoded === "") return "&";
    const bytes = Buffer.from(encoded.replaceAll(",", "/"), "base64");
    if (bytes.length % 2 !== 0) return run;
    let decoded = "";
    for (let i = 0; i < bytes.length; i += 2) {
      decoded += String.fromCharCode(bytes.readUInt16BE(i));
    }
    return decoded;
  });
}

export function isContinuation(part: string): boolean {
  const previous = part.lastIndexOf("\r\n", part.length - 3);
  return part.slice(previous < 0 ? 0 : previous + 2).startsWith("+");
}

/** Payload of the literal that follows `marker` in a FETCH response. */
export function extractImapLiteral(raw: string, marker: string): string | null {
  const index = raw.indexOf(marker);
  if (index < 0) return null;
  const slice = raw.slice(index);
  const literal = slice.match(/\{(\d+)\}\r\n/u);
  if (!literal?.[1]) return null;
  const size = Number(literal[1]);
  const start = slice.indexOf("\r\n") + 2;
  return slice.slice(start, start + size);
}
