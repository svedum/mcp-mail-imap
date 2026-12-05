import { expect, test } from "bun:test";
import PostalMime from "postal-mime";
import { composeMessage, encodeHeaderText } from "./message.js";

const mail = {
  from: "me@yandex.ru",
  to: ["anna@mail.ru"],
  cc: ["boss@yandex.ru"],
  subject: "Встреча завтра в 10:00",
  body: "Привет!\n\nДо встречи.\n.\nКонец",
};

test("headers end with a blank line and nothing breaks SMTP DATA", () => {
  const message = composeMessage(mail, {
    now: new Date("2026-09-24T10:00:00Z"),
    messageId: "id-1",
  });
  const [head, body] = message.split("\r\n\r\n");
  expect(head).toContain("Date: Thu, 24 Sep 2026 10:00:00 GMT");
  expect(head).toContain("Message-ID: <id-1@yandex.ru>");
  expect(head).toContain("Content-Transfer-Encoding: base64");
  expect(body).toBeDefined();
  expect(/(?<!\r)\n/u.test(message)).toBe(false);
  expect(/^\./mu.test(message)).toBe(false);
  expect(/^[\x20-\x7e\r\n\t]*$/u.test(message)).toBe(true);
});

test("a mail client reads back the same subject, recipients, and text", async () => {
  const parsed = await PostalMime.parse(composeMessage(mail));
  expect(parsed.subject).toBe(mail.subject);
  expect(parsed.to?.map((to) => to.address)).toEqual(["anna@mail.ru"]);
  expect(parsed.cc?.map((cc) => cc.address)).toEqual(["boss@yandex.ru"]);
  expect(parsed.text?.replace(/\r\n/gu, "\n")).toBe(mail.body);
});

test("a long Cyrillic subject folds into short encoded words", async () => {
  const subject =
    "Очень длинная тема письма про квартальный отчёт и планы".repeat(3);
  const encoded = encodeHeaderText(subject);
  for (const word of encoded.split("\r\n ")) {
    expect(word.length).toBeLessThanOrEqual(75);
  }
  const parsed = await PostalMime.parse(composeMessage({ ...mail, subject }));
  expect(parsed.subject).toBe(subject);
});

test("addresses and subjects cannot inject headers", () => {
  expect(() =>
    composeMessage({ ...mail, to: ["anna@mail.ru\r\nBcc: spy@x.ru"] }),
  ).toThrow("Invalid email address");
  expect(() => composeMessage({ ...mail, to: [] })).toThrow("recipient");
  expect(encodeHeaderText("Hi\r\nBcc: spy@x.ru")).toBe("Hi Bcc: spy@x.ru");
});

test("the base64 body carries canonical CRLF line breaks", () => {
  const message = composeMessage({ ...mail, body: "a\nb\r\nc\rd" });
  const body = message.split("\r\n\r\n")[1] ?? "";
  expect(Buffer.from(body, "base64").toString("utf8")).toBe("a\r\nb\r\nc\r\nd");
});
