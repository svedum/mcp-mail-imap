import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveMailAuth } from "./auth.js";

test("resolveMailAuth prefers IMAP_USER / IMAP_PASSWORD", async () => {
  const auth = await resolveMailAuth({
    IMAP_USER: "a@b.ru",
    IMAP_PASSWORD: "secret",
    PLUGIN_OAUTH_CREDENTIALS_PATH: "/no/such/file",
  });
  expect(auth).toEqual({
    method: "password",
    user: "a@b.ru",
    password: "secret",
  });
});

test("resolveMailAuth reads the OAuth credentials file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mail-auth-"));
  const path = join(dir, "credentials.json");
  await writeFile(
    path,
    JSON.stringify({
      access_token: "tok",
      email: "user@yandex.ru",
      expiry_date: Date.now() + 60_000,
    }),
  );
  const auth = await resolveMailAuth({
    PLUGIN_OAUTH_CREDENTIALS_PATH: path,
  });
  expect(auth).toEqual({
    method: "xoauth2",
    email: "user@yandex.ru",
    accessToken: "tok",
  });
});
