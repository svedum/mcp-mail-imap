import { afterAll, beforeAll, expect, test } from "bun:test";
import { installLegacyCharsets } from "./charsets.js";
import { renderEmail } from "./mime.js";

let restore: () => void = () => {};
beforeAll(() => {
  restore = installLegacyCharsets();
});
afterAll(() => restore());

function mail(headers: string[], body: string): Uint8Array {
  return Buffer.from([...headers, "", body].join("\r\n"), "latin1");
}

test("KOI8-R subject and windows-1251 body decode to Cyrillic", async () => {
  const text = await renderEmail(
    mail(
      [
        "From: a@b.ru",
        "Subject: =?KOI8-R?B?8NLJ18XU?=",
        "Content-Type: text/plain; charset=windows-1251",
        "Content-Transfer-Encoding: quoted-printable",
      ],
      "=D1=F7=E5=F2 =B95",
    ),
  );
  expect(text).toContain("Subject: Привет");
  expect(text).toContain("Счет №5");
});

test("cp1251 and iso-8859-5 labels and raw 8-bit bodies decode too", async () => {
  const cp1251 = await renderEmail(
    mail(
      ["From: a@b.ru", "Content-Type: text/plain; charset=cp1251"],
      Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]).toString("latin1"),
    ),
  );
  expect(cp1251).toContain("Привет");
  const iso = await renderEmail(
    mail(["From: a@b.ru", "Subject: =?iso-8859-5?Q?=BF=E0=D8=D2=D5=E2?="], ""),
  );
  expect(iso).toContain("Subject: Привет");
});

test("labels the runtime knows still go to the native decoder", () => {
  expect(new TextDecoder("utf-8").decode(Buffer.from("ок"))).toBe("ок");
  expect(() => new TextDecoder("no-such-charset")).toThrow();
});
