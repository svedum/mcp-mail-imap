import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMailCredentials } from "./credentials.js";

async function file(content: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "razum-mail-creds-"));
  const path = join(dir, "credentials.json");
  await writeFile(path, `${JSON.stringify(content)}\n`);
  return path;
}

test("loadMailCredentials reads the access token the host copied", async () => {
  const path = await file({
    access_token: "access-1",
    email: "user@yandex.ru",
    expiry_date: 2_000,
  });
  expect(await loadMailCredentials(path, 1_000)).toEqual({
    access_token: "access-1",
    email: "user@yandex.ru",
    expiry_date: 2_000,
  });
});

test("a file with the app secret from before ADR 0173 is not used", async () => {
  const path = await file({
    access_token: "access-1",
    email: "user@yandex.ru",
    client_id: "id",
    client_secret: "secret",
    refresh_token: "refresh-1",
    token_url: "https://oauth.yandex.ru/token",
  });
  await expect(loadMailCredentials(path)).rejects.toThrow(/not authenticated/u);
});

test("an expired token asks to reconnect instead of failing in IMAP", async () => {
  const path = await file({
    access_token: "access-1",
    email: "user@yandex.ru",
    expiry_date: 1_000,
  });
  await expect(loadMailCredentials(path, 1_000)).rejects.toThrow(/expired/u);
});

test("a missing file says the plugin is not signed in", async () => {
  await expect(
    loadMailCredentials(join(tmpdir(), "razum-mail-missing", "x.json")),
  ).rejects.toThrow(/not authenticated/u);
});
