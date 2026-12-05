import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  attachmentUri,
  decodeMimeText,
  decodeParam,
  decodeQuotedPrintable,
  decodeTransferEncoding,
  findBodyTextPart,
  IMAP_PART_MAX_BYTES,
  listDownloadableParts,
  parseAttachmentUri,
  parseBodystructure,
} from "./bodystructure.js";
import { installLegacyCharsets } from "./charsets.js";

let restoreCharsets: () => void = () => {};
beforeAll(() => {
  restoreCharsets = installLegacyCharsets();
});
afterAll(() => restoreCharsets());

test("URI round-trip encodes Cyrillic folders", () => {
  const uri = attachmentUri("Отправленные", "42", "2.1");
  expect(uri).toBe(
    "mail://%D0%9E%D1%82%D0%BF%D1%80%D0%B0%D0%B2%D0%BB%D0%B5%D0%BD%D0%BD%D1%8B%D0%B5/42/part/2.1",
  );
  expect(parseAttachmentUri(uri)).toEqual({
    folder: "Отправленные",
    uid: "42",
    section: "2.1",
  });
});

test("parseAttachmentUri rejects bad shapes", () => {
  expect(() => parseAttachmentUri("https://x")).toThrow(/mail:\/\//);
  expect(() => parseAttachmentUri("mail://INBOX/x/part/1")).toThrow(/UID/);
  expect(() => parseAttachmentUri("mail://INBOX/1/part/a")).toThrow(/section/);
});

test("multipart/mixed: text under alternative + PDF attachment", () => {
  // ( ((text)(html) "ALTERNATIVE") (application …) "MIXED" )
  const structure = `(
    (
      ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "BASE64" 20 1)
      ("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "7BIT" 40 2)
      "ALTERNATIVE"
    )
    ("APPLICATION" "PDF" ("NAME" "report.pdf") NIL NIL "BASE64" 2048 NIL
      ("ATTACHMENT" ("FILENAME" "report.pdf")) NIL)
    "MIXED"
  )`.replace(/\s+/gu, " ");
  const { parts } = parseBodystructure(`BODYSTRUCTURE ${structure}`);
  expect(parts.map((part) => part.section)).toEqual(["1.1", "1.2", "2"]);
  expect(findBodyTextPart(parts)?.section).toBe("1.1");
  const files = listDownloadableParts(parts);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatchObject({
    section: "2",
    filename: "report.pdf",
    mimeType: "application/pdf",
    size: 2048,
    disposition: "attachment",
  });
});

test("single-part text message uses section 1", () => {
  const { parts } = parseBodystructure(
    `("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 12 1)`,
  );
  expect(parts).toHaveLength(1);
  expect(parts[0]?.section).toBe("1");
  expect(parts[0]?.charset).toBe("UTF-8");
  expect(parts[0]?.isBodyText).toBe(true);
  expect(listDownloadableParts(parts)).toEqual([]);
});

test("BODYSTRUCTURE charset decodes windows-1251 and koi8-r body to Cyrillic", () => {
  const win = parseBodystructure(
    `("TEXT" "PLAIN" ("CHARSET" "windows-1251") NIL NIL "BASE64" 8 1)`,
  );
  expect(win.parts[0]?.charset).toBe("windows-1251");
  const winBytes = decodeTransferEncoding(
    Buffer.from(
      Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]).toString("base64"),
      "utf8",
    ),
    "BASE64",
  );
  expect(decodeMimeText(winBytes, win.parts[0]?.charset ?? null)).toBe(
    "Привет",
  );

  const koi = parseBodystructure(
    `("TEXT" "PLAIN" ("CHARSET" "koi8-r") NIL NIL "8BIT" 6 1)`,
  );
  expect(koi.parts[0]?.charset).toBe("koi8-r");
  expect(
    decodeMimeText(
      Buffer.from([0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4]),
      koi.parts[0]?.charset ?? null,
    ),
  ).toBe("Привет");

  const cp = parseBodystructure(
    `("TEXT" "HTML" ("CHARSET" "cp1251") NIL NIL "7BIT" 6 1)`,
  );
  expect(cp.parts[0]?.charset).toBe("cp1251");
  expect(
    decodeMimeText(
      Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]),
      cp.parts[0]?.charset ?? null,
    ),
  ).toBe("Привет");
});

test("inline image with filename is downloadable; plain body is not", () => {
  const structure = `(
    ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 5 1)
    ("IMAGE" "PNG" ("NAME" "logo.png") "<cid@x>" NIL "BASE64" 100 NIL
      ("INLINE" ("FILENAME" "logo.png")) NIL)
    "RELATED"
  )`.replace(/\s+/gu, " ");
  const { parts } = parseBodystructure(structure);
  const files = listDownloadableParts(parts);
  expect(files).toHaveLength(1);
  expect(files[0]?.filename).toBe("logo.png");
  expect(files[0]?.disposition).toBe("inline");
});

test("RFC 2047 filename in disposition params", () => {
  expect(decodeParam("=?UTF-8?B?0L7RgtGH0ZHRgg==?=")).toBe("отчёт");
});

test("CTE base64 and quoted-printable decode", () => {
  expect(
    decodeTransferEncoding(
      Buffer.from("0J/RgNC40LLQtdGC", "utf8"),
      "BASE64",
    ).toString("utf8"),
  ).toBe("Привет");
  expect(
    decodeQuotedPrintable(
      Buffer.from("=D0=9F=D1=80=D0=B8=D0=B2=D0=B5=D1=82", "latin1"),
    ).toString("utf8"),
  ).toBe("Привет");
});

test("part size cap is 100 MiB", () => {
  expect(IMAP_PART_MAX_BYTES).toBe(100 * 1024 * 1024);
});
