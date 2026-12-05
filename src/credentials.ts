import { readFile } from "node:fs/promises";

/**
 * What the host writes for this MCP (ADR 0173): the access token and the
 * mailbox. The platform signed in and refreshes the token; the host copies a
 * fresh one before each call. No refresh token or app secret here.
 */
export interface MailCredentials {
  access_token: string;
  email: string;
  /** Epoch ms. */
  expiry_date?: number;
}

const NOT_SIGNED_IN =
  "Mail plugin is not authenticated. Sign in again in Personalization → Подключения.";

export async function loadMailCredentials(
  path: string,
  now: number = Date.now(),
): Promise<MailCredentials> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    throw new Error(NOT_SIGNED_IN);
  }
  // A file from before ADR 0173 carries the app secret: never use it.
  if (
    "client_secret" in parsed ||
    typeof parsed.access_token !== "string" ||
    typeof parsed.email !== "string"
  ) {
    throw new Error(NOT_SIGNED_IN);
  }
  const expiry =
    typeof parsed.expiry_date === "number" ? parsed.expiry_date : undefined;
  if (expiry !== undefined && expiry <= now) {
    throw new Error(
      "Mail sign-in expired and could not be renewed. Check the connection to Svedum or sign in again in Personalization → Подключения.",
    );
  }
  return {
    access_token: parsed.access_token,
    email: parsed.email,
    ...(expiry !== undefined ? { expiry_date: expiry } : {}),
  };
}
