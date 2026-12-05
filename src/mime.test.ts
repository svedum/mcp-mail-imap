import { expect, test } from "bun:test";
import { renderEmail, renderMessageView, renderSearchHits } from "./mime.js";

const utf8 = (text: string) => new TextEncoder().encode(text);
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

test("multipart: decoded headers, text part, and attachment names", async () => {
  const raw = [
    'From: "=?UTF-8?B?0JDQvdC90LA=?=" <anna@mail.ru>',
    "To: me@yandex.ru",
    `Subject: =?UTF-8?B?${b64("Отчёт за сентябрь")}?=`,
    "Date: Thu, 24 Sep 2026 10:00:00 +0300",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="outer"',
    "",
    "--outer",
    'Content-Type: multipart/alternative; boundary="inner"',
    "",
    "--inner",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64("Добрый день!\nОтчёт во вложении."),
    "--inner",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>Добрый день!</p>",
    "--inner--",
    "--outer",
    'Content-Type: application/pdf; name="report.pdf"',
    'Content-Disposition: attachment; filename="report.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.alloc(2048, 1).toString("base64"),
    "--outer--",
    "",
  ].join("\r\n");
  const text = await renderEmail(utf8(raw));
  expect(text).toContain("From: Анна <anna@mail.ru>");
  expect(text).toContain("Subject: Отчёт за сентябрь");
  expect(text).toContain("Attachments: report.pdf (application/pdf, 2 KB)");
  expect(text).toContain("Добрый день!\nОтчёт во вложении.");
  expect(text).not.toContain("AQEB");
});

test("HTML-only quoted-printable mail becomes plain text", async () => {
  const raw = [
    "From: shop@example.com",
    "To: me@yandex.ru",
    "Subject: Order",
    "Content-Type: text/html; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "<html><body><h1>=D0=97=D0=B0=D0=BA=D0=B0=D0=B7</h1><p>Total: 5&nbsp;=",
    "000 =E2=82=BD</p></body></html>",
    "",
  ].join("\r\n");
  const text = await renderEmail(utf8(raw));
  expect(text).toContain("Заказ");
  expect(text).toContain("5 000 ₽");
  expect(text).not.toContain("<p>");
});

test("a long body is cut with a note", async () => {
  const raw = `Subject: Long\r\nContent-Type: text/plain\r\n\r\n${"x".repeat(100)}`;
  const text = await renderEmail(utf8(raw), 10);
  expect(text).toContain(`${"x".repeat(10)}\n\n[… 90 more characters]`);
});

test("htmlToText keeps structure, links, and entities", async () => {
  const { htmlToText } = await import("./mime");
  expect(
    htmlToText(
      '<style>p{}</style><p>Hi &amp; bye</p><ul><li>one</li><li>two</li></ul><a href="https://x.ru/a">open</a>',
    ),
  ).toBe("Hi & bye\n\n• one\n• two\n\nopen (https://x.ru/a)");
});

test("search hits: one decoded line per message", async () => {
  const header = utf8(
    `From: =?UTF-8?B?${b64("Анна")}?= <anna@mail.ru>\r\nSubject: =?UTF-8?B?${b64("Счёт")}?=\r\nDate: Thu, 24 Sep 2026 10:00:00 +0000\r\n`,
  );
  expect(await renderSearchHits([{ uid: "42", unread: true, header }])).toBe(
    "uid | date | from | subject | status\n42 | 2026-09-24T10:00:00.000Z | Анна <anna@mail.ru> | Счёт | unread",
  );
  expect(await renderSearchHits([])).toBe("No messages found.");
});

test("a character split across two base64 encoded-words decodes whole", async () => {
  // "Привет" in UTF-8, cut between the bytes of «и».
  const text = await renderEmail(
    Buffer.from(
      "From: a@b.ru\r\nSubject: =?UTF-8?B?0J/RgNC=?= =?UTF-8?B?uNCy0LXRgg==?=\r\n\r\nbody",
      "latin1",
    ),
  );
  expect(text).toContain("Subject: Привет");
});

test("message view lists attachment URIs without file bytes", async () => {
  const text = await renderMessageView({
    folder: "INBOX",
    uid: "9",
    header: utf8(
      "From: a@b.ru\r\nTo: me@yandex.ru\r\nSubject: Files\r\nDate: Thu, 24 Sep 2026 10:00:00 +0000\r\n",
    ),
    bodyText: "see attached",
    bodyMimeType: "text/plain",
    attachments: [
      {
        section: "2",
        filename: "report.pdf",
        mimeType: "application/pdf",
        size: 2048,
        disposition: "attachment",
        uri: "mail://INBOX/9/part/2",
      },
    ],
    parts: [],
  });
  expect(text).toContain("Subject: Files");
  expect(text).toContain("see attached");
  expect(text).toContain(
    "Attachments: report.pdf (application/pdf, 2 KB) <mail://INBOX/9/part/2>",
  );
  expect(text).not.toContain("%PDF");
});
