import type { Socket } from "node:net";
import { connect } from "node:tls";
import { assertMailAddress, composeMessage } from "./message.js";
import {
  encodePlainAuth,
  encodeXoauth2,
  type MailAuth,
  mailIdentity,
  type MailProvider,
} from "./providers.js";

export async function smtpSend(options: {
  provider: MailProvider;
  auth: MailAuth;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
}): Promise<void> {
  // Validate and build before connecting: a bad address never reaches RCPT.
  const from = mailIdentity(options.auth);
  const message = composeMessage({
    from,
    to: options.to,
    cc: options.cc,
    subject: options.subject,
    body: options.body,
  });
  const recipients = [...options.to, ...options.cc].map(assertMailAddress);
  const socket = await tlsConnect(
    options.provider.smtpHost,
    options.provider.smtpPort,
  );
  await smtpDeliver(socket, {
    auth: options.auth,
    recipients,
    message,
  });
}

/** No byte from the server for this long fails the conversation. */
const SMTP_IDLE_TIMEOUT_MS = 60_000;

/** The SMTP conversation on a connected socket; always destroys it. */
export async function smtpDeliver(
  socket: Socket,
  options: {
    auth: MailAuth;
    recipients: string[];
    message: string;
    idleTimeoutMs?: number;
  },
): Promise<void> {
  const timeoutMs = options.idleTimeoutMs ?? SMTP_IDLE_TIMEOUT_MS;
  socket.setTimeout(timeoutMs, () => {
    socket.destroy(new Error(`SMTP server timed out after ${timeoutMs}ms`));
  });
  const { message, recipients, auth } = options;
  const from = mailIdentity(auth);
  try {
    await expect(socket, 220);
    await writeLine(socket, `EHLO svedum.local`);
    await expect(socket, 250);
    if (auth.method === "xoauth2") {
      const token = encodeXoauth2(auth.email, auth.accessToken);
      await writeLine(socket, `AUTH XOAUTH2 ${token}`);
    } else {
      const token = encodePlainAuth(auth.user, auth.password);
      await writeLine(socket, `AUTH PLAIN ${token}`);
    }
    await expect(socket, 235);
    await writeLine(socket, `MAIL FROM:<${from}>`);
    await expect(socket, 250);
    for (const recipient of recipients) {
      await writeLine(socket, `RCPT TO:<${recipient}>`);
      await expect(socket, 250);
    }
    await writeLine(socket, "DATA");
    await expect(socket, 354);
    await writeLine(socket, `${message}\r\n.`);
    await expect(socket, 250);
    await writeLine(socket, "QUIT");
  } finally {
    socket.destroy();
  }
}

function tlsConnect(
  host: string,
  port: number,
): Promise<ReturnType<typeof connect>> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername: host }, () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

function writeLine(socket: Socket, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(`${line}\r\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function expect(socket: Socket, code: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const settle = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onError = (error: Error) => {
      settle();
      reject(error);
    };
    const onClose = () => {
      settle();
      reject(
        new Error(
          `SMTP connection closed while waiting for ${code}${
            buffer.trim() ? `: ${buffer.trim()}` : ""
          }`,
        ),
      );
    };
    if (socket.destroyed) {
      onClose();
      return;
    }
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\r\n").filter(Boolean);
      const last = lines[lines.length - 1] ?? "";
      if (/^\d{3}[\s-]/.test(last) && last[3] === " ") {
        settle();
        const actual = Number(last.slice(0, 3));
        if (actual !== code) {
          reject(new Error(`SMTP ${code} expected, got ${buffer.trim()}`));
          return;
        }
        resolve(buffer);
      }
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}
