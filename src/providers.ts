export type MailProviderId = "yandex" | "mailru" | "custom";

export interface MailProvider {
  id: MailProviderId;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
}

/** How the process authenticates to IMAP/SMTP. */
export type MailAuth =
  | { method: "xoauth2"; email: string; accessToken: string }
  | { method: "password"; user: string; password: string };

const PROVIDERS: Record<"yandex" | "mailru", MailProvider> = {
  yandex: {
    id: "yandex",
    imapHost: "imap.yandex.com",
    imapPort: 993,
    smtpHost: "smtp.yandex.com",
    smtpPort: 465,
  },
  mailru: {
    id: "mailru",
    imapHost: "imap.mail.ru",
    imapPort: 993,
    smtpHost: "smtp.mail.ru",
    smtpPort: 465,
  },
};

function envPort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Invalid port "${raw}"`);
  }
  return n;
}

/**
 * Hosts from `MAIL_PROVIDER=yandex|mailru`, or from `IMAP_HOST` (+ optional
 * SMTP_* / ports) when the branded presets are not set.
 */
export function resolveMailProvider(
  env: NodeJS.ProcessEnv = process.env,
): MailProvider {
  const id = env.MAIL_PROVIDER?.trim();
  if (id === "yandex" || id === "mailru") return PROVIDERS[id];
  const imapHost = env.IMAP_HOST?.trim();
  if (imapHost) {
    return {
      id: "custom",
      imapHost,
      imapPort: envPort(env.IMAP_PORT, 993),
      smtpHost: env.SMTP_HOST?.trim() || imapHost,
      smtpPort: envPort(env.SMTP_PORT, 465),
    };
  }
  throw new Error(
    'Set MAIL_PROVIDER to "yandex" or "mailru", or IMAP_HOST (and IMAP_USER / IMAP_PASSWORD) for a custom server.',
  );
}

export function mailIdentity(auth: MailAuth): string {
  return auth.method === "xoauth2" ? auth.email : auth.user;
}

export function encodeXoauth2(email: string, accessToken: string): string {
  const raw = `user=${email}\x01auth=Bearer ${accessToken}\x01\x01`;
  return Buffer.from(raw, "utf8").toString("base64");
}

/** SASL PLAIN initial response: NUL user NUL password. */
export function encodePlainAuth(user: string, password: string): string {
  return Buffer.from(`\0${user}\0${password}`, "utf8").toString("base64");
}
