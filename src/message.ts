import { randomUUID } from "node:crypto";

export interface OutgoingMail {
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
}

/** Plain address only: no display name, no header-breaking characters. */
const ADDRESS_RE = /^[^\s<>,;"()]+@[^\s<>,;"()]+$/u;
/** Bytes per RFC 2047 word: `=?UTF-8?B?` + 60 base64 chars + `?=` = 72 ≤ 75. */
const ENCODED_WORD_BYTES = 45;
const BASE64_LINE = 76;

export function assertMailAddress(address: string): string {
  const trimmed = address.trim();
  if (!ADDRESS_RE.test(trimmed)) {
    throw new Error(`Invalid email address: ${JSON.stringify(address)}`);
  }
  return trimmed;
}

/**
 * RFC 5322 message for SMTP DATA, without the terminating `.` line.
 * The body goes as base64 UTF-8: no bare LF, no dot-stuffing, no 8BITMIME.
 */
export function composeMessage(
  mail: OutgoingMail,
  options: { now?: Date; messageId?: string } = {},
): string {
  const from = assertMailAddress(mail.from);
  const to = mail.to.map(assertMailAddress);
  const cc = mail.cc.map(assertMailAddress);
  if (to.length === 0) throw new Error("At least one recipient is required");
  const domain = from.slice(from.indexOf("@") + 1);
  const headers = [
    `From: ${from}`,
    `To: ${to.join(", ")}`,
    ...(cc.length > 0 ? [`Cc: ${cc.join(", ")}`] : []),
    `Subject: ${encodeHeaderText(mail.subject)}`,
    `Date: ${(options.now ?? new Date()).toUTCString()}`,
    `Message-ID: <${options.messageId ?? randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ];
  const body = Buffer.from(mail.body.replace(/\r\n|\r|\n/gu, "\r\n"), "utf8")
    .toString("base64")
    .replace(new RegExp(`.{1,${BASE64_LINE}}`, "gu"), "$&\r\n")
    .trimEnd();
  return `${headers.join("\r\n")}\r\n\r\n${body}`;
}

/** ASCII stays as is; anything else becomes folded RFC 2047 B-words. */
export function encodeHeaderText(value: string): string {
  const text = value.replace(/[\r\n]+/gu, " ").trim();
  if (/^[\x20-\x7e]*$/u.test(text)) return text;
  const words: string[] = [];
  let chunk = "";
  for (const char of text) {
    const next = chunk + char;
    if (Buffer.byteLength(next, "utf8") > ENCODED_WORD_BYTES) {
      words.push(chunk);
      chunk = char;
    } else {
      chunk = next;
    }
  }
  if (chunk) words.push(chunk);
  return words
    .map(
      (word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`,
    )
    .join("\r\n ");
}
