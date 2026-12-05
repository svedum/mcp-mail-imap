import { expect, test } from "bun:test";
import {
  encodePlainAuth,
  encodeXoauth2,
  resolveMailProvider,
} from "./providers.js";

test("encodeXoauth2 matches the IMAP/SMTP SASL blob", () => {
  const encoded = encodeXoauth2("user@yandex.ru", "token");
  expect(Buffer.from(encoded, "base64").toString("utf8")).toBe(
    "user=user@yandex.ru\x01auth=Bearer token\x01\x01",
  );
});

test("encodePlainAuth is NUL-delimited user and password", () => {
  const encoded = encodePlainAuth("a@b.ru", "secret");
  expect(Buffer.from(encoded, "base64").toString("utf8")).toBe(
    "\0a@b.ru\0secret",
  );
});

test("resolveMailProvider maps yandex and mailru hosts", () => {
  expect(resolveMailProvider({ MAIL_PROVIDER: "yandex" }).imapHost).toBe(
    "imap.yandex.com",
  );
  expect(resolveMailProvider({ MAIL_PROVIDER: "mailru" }).smtpHost).toBe(
    "smtp.mail.ru",
  );
});

test("resolveMailProvider builds a custom host from IMAP_HOST", () => {
  const provider = resolveMailProvider({
    IMAP_HOST: "imap.example.com",
    IMAP_PORT: "993",
    SMTP_HOST: "smtp.example.com",
    SMTP_PORT: "587",
  });
  expect(provider).toEqual({
    id: "custom",
    imapHost: "imap.example.com",
    imapPort: 993,
    smtpHost: "smtp.example.com",
    smtpPort: 587,
  });
});

test("resolveMailProvider requires a preset or IMAP_HOST", () => {
  expect(() => resolveMailProvider({})).toThrow(/MAIL_PROVIDER|IMAP_HOST/);
});
