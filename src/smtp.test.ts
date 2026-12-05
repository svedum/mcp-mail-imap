import { test as bunTest, expect } from "bun:test";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { smtpDeliver } from "./smtp.js";

/**
 * Bun 1.4.2 on Windows: the `test:fast` worker running this file crashes in
 * most runs (segfault in libuv `uv__fast_poll_process_poll_req`, null), a Bun
 * bug — alone or in a small `--parallel` run the file passes. The SMTP
 * conversation is plain sockets and the same on every OS.
 */
const test = bunTest.skipIf(process.platform === "win32");

async function fakeSmtp(
  onLine: (socket: Socket, line: string) => void,
): Promise<{ socket: () => Promise<Socket>; stop: () => void }> {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.write("220 ready\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let eol = buffer.indexOf("\r\n"); eol >= 0; ) {
        onLine(socket, buffer.slice(0, eol));
        buffer = buffer.slice(eol + 2);
        eol = buffer.indexOf("\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    socket: () =>
      new Promise((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => resolve(socket));
        socket.once("error", reject);
      }),
    stop: () => server.close(),
  };
}

const delivery = {
  auth: {
    method: "xoauth2" as const,
    email: "me@yandex.ru",
    accessToken: "token",
  },
  recipients: ["anna@mail.ru"],
  message: "Subject: x\r\n\r\nbody",
};

test("a server closing mid-conversation fails the send instead of hanging", async () => {
  const fake = await fakeSmtp((socket, line) => {
    if (line.startsWith("EHLO")) socket.write("250 hi\r\n");
    else if (line.startsWith("AUTH")) socket.end();
  });
  await expect(smtpDeliver(await fake.socket(), delivery)).rejects.toThrow(
    /closed/u,
  );
  fake.stop();
});

test("a silent server times the send out", async () => {
  const fake = await fakeSmtp(() => {});
  await expect(
    smtpDeliver(await fake.socket(), { ...delivery, idleTimeoutMs: 50 }),
  ).rejects.toThrow(/timed out/u);
  fake.stop();
});
