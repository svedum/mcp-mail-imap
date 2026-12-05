import { loadMailCredentials } from "./credentials.js";
import type { MailAuth } from "./providers.js";

const CREDENTIALS_ENV = "PLUGIN_OAUTH_CREDENTIALS_PATH";

/**
 * Password env wins when both IMAP_USER and IMAP_PASSWORD are set (custom
 * IMAP). Otherwise the host OAuth credentials file (Yandex / Mail.ru).
 */
export async function resolveMailAuth(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): Promise<MailAuth> {
  const user = env.IMAP_USER?.trim();
  const password = env.IMAP_PASSWORD;
  if (user && password !== undefined && password !== "") {
    return { method: "password", user, password };
  }

  const path = env[CREDENTIALS_ENV]?.trim();
  if (!path) {
    throw new Error(
      "Mail is not authenticated. Sign in (OAuth) or set IMAP_USER and IMAP_PASSWORD.",
    );
  }
  const credentials = await loadMailCredentials(path, now);
  return {
    method: "xoauth2",
    email: credentials.email,
    accessToken: credentials.access_token,
  };
}
