import { expect, test } from "bun:test";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import {
  commandChunks,
  decodeMailboxName,
  encodeMailboxName,
  extractImapLiteral,
  ImapSession,
  isContinuation,
  newestUids,
  parseFetchResponses,
  parseListResponse,
  readImapMessage,
  taggedResponseEnd,
} from "./imap.js";

test("a message line starting with the tag does not end the response", () => {
  const body = "Hi\r\nA3 OK looks like a tag\r\n";
  const head = `* 1 FETCH (UID 7 BODY[] {${body.length}}\r\n`;
  const done = `${head}${body})\r\nA3 OK FETCH done\r\n`;
  expect(taggedResponseEnd(done.slice(0, head.length + 5), "A3")).toBe(-1);
  expect(taggedResponseEnd(done, "A3")).toBe(done.length);
  expect(extractImapLiteral(done, "BODY[]")).toBe(body);
});

test("literal sizes are bytes: 8-bit bodies survive the latin1 wire", () => {
  const bytes = Buffer.from("Тема: привет\r\n", "utf8");
  const wire = `* 1 FETCH (BODY[] {${bytes.length}}\r\n${bytes.toString("latin1")})\r\nA2 OK\r\n`;
  const literal = extractImapLiteral(wire, "BODY[]");
  expect(Buffer.from(literal ?? "", "latin1").toString("utf8")).toBe(
    "Тема: привет\r\n",
  );
});

test("a continuation request ends the read so the client can answer", () => {
  const challenge = "+ eyJzdGF0dXMiOiI0MDAifQ==\r\n";
  expect(taggedResponseEnd(challenge, "A1")).toBe(challenge.length);
  expect(isContinuation(challenge)).toBe(true);
  expect(isContinuation("* OK\r\nA1 NO failed\r\n")).toBe(false);
});

test("a Cyrillic query goes as a literal after the server's +", () => {
  const chunks = commandChunks("A4 UID SEARCH", [
    "CHARSET UTF-8 TEXT",
    { literal: "счёт" },
  ]);
  expect(chunks.map((chunk) => chunk.toString("utf8"))).toEqual([
    "A4 UID SEARCH CHARSET UTF-8 TEXT {8}\r\n",
    "счёт\r\n",
  ]);
  expect(commandChunks("A5 SELECT", ['"INBOX"'])[0]?.toString()).toBe(
    'A5 SELECT "INBOX"\r\n',
  );
});

test("FETCH items: UID and FLAGS before or after the header literal", () => {
  const one = "Subject: A\r\n\r\n";
  const two = "Subject: B\r\n\r\n";
  const raw = [
    `* 1 FETCH (UID 10 FLAGS (\\Seen) BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {${one.length}}`,
    `${one})`,
    `* 2 FETCH (BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {${two.length}}`,
    `${two} UID 11 FLAGS ())`,
    "A6 OK done",
    "",
  ].join("\r\n");
  expect(parseFetchResponses(raw)).toEqual([
    { uid: "10", flags: "\\Seen", literals: [one] },
    { uid: "11", flags: "", literals: [two] },
  ]);
});

async function fakeImapServer(
  onLine: (socket: Socket, tag: string, command: string) => void,
): Promise<{ socket: () => Promise<Socket>; stop: () => void }> {
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.write("* OK ready\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      for (let eol = buffer.indexOf("\r\n"); eol >= 0; ) {
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        const space = line.indexOf(" ");
        onLine(socket, line.slice(0, space), line.slice(space + 1));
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

test("a server that drops the connection rejects the command instead of hanging", async () => {
  const fake = await fakeImapServer((socket, tag, command) => {
    if (command.startsWith("AUTHENTICATE")) socket.end();
    else socket.write(`${tag} OK\r\n`);
  });
  const session = await ImapSession.attach(await fake.socket());
  await expect(session.command("AUTHENTICATE", "XOAUTH2 x")).rejects.toThrow(
    /closed/u,
  );
  await session.close();
  fake.stop();
});

test("LOGOUT answered by BYE and a close still lets close() finish", async () => {
  const fake = await fakeImapServer((socket, tag, command) => {
    if (command === "LOGOUT") {
      socket.end("* BYE bye\r\n");
      return;
    }
    socket.write(`${tag} OK\r\n`);
  });
  const session = await ImapSession.attach(await fake.socket());
  await session.command("NOOP");
  await session.close();
  fake.stop();
});

test("a silent server times the command out", async () => {
  const fake = await fakeImapServer(() => {});
  const session = await ImapSession.attach(await fake.socket(), {
    idleTimeoutMs: 50,
  });
  await expect(session.command("NOOP")).rejects.toThrow(/timed out/u);
  await session.close();
  fake.stop();
});

test("a CR/LF in a folder name cannot smuggle another IMAP command", () => {
  expect(() => encodeMailboxName("x\r\nB1 UID MOVE 1:* Spam")).toThrow(
    /control/u,
  );
  expect(() => encodeMailboxName("x\0")).toThrow(/control/u);
});

test("folder names round-trip through modified UTF-7", () => {
  expect(encodeMailboxName("Отправленные")).toBe(
    "&BB4EQgQ,BEAEMAQyBDsENQQ9BD0ESwQ1-",
  );
  expect(decodeMailboxName("&BB4EQgQ,BEAEMAQyBDsENQQ9BD0ESwQ1-")).toBe(
    "Отправленные",
  );
  expect(encodeMailboxName("A&B")).toBe("A&-B");
  expect(decodeMailboxName("A&-B")).toBe("A&B");
  expect(encodeMailboxName("INBOX/Счета 2026")).toBe(
    "INBOX/&BCEERwQ1BEIEMA- 2026",
  );
  expect(decodeMailboxName(encodeMailboxName("📎 вложения"))).toBe(
    "📎 вложения",
  );
});

test("LIST lines: quoted, NIL-delimited and mUTF-7 folder names", () => {
  const raw = [
    '* LIST (\\HasNoChildren) "|" "INBOX"',
    '* LIST (\\HasNoChildren \\Sent) "|" "&BB4EQgQ,BEAEMAQyBDsENQQ9BD0ESwQ1-"',
    "* LIST (\\Noselect) NIL Archive",
    '* LIST () "/" "a\\\\b \\"c\\""',
    "A2 OK done",
    "",
  ].join("\r\n");
  expect(parseListResponse(raw)).toEqual([
    "INBOX",
    "Отправленные",
    "Archive",
    'a\\b "c"',
  ]);
});

test("search keeps the highest UIDs even when SEARCH lists them unordered", () => {
  expect(newestUids("* SEARCH 5 3 9\r\nA3 OK\r\n", 2)).toEqual(["9", "5"]);
});

test("a huge message is read only up to the cap and says so", async () => {
  const fetched: string[] = [];
  const message = `Subject: big\r\n\r\n${"x".repeat(5000)}`;
  const fake = await fakeImapServer((socket, tag, command) => {
    if (command.startsWith("UID FETCH")) {
      fetched.push(command);
      if (command.includes("RFC822.SIZE")) {
        socket.write(
          `* 1 FETCH (UID 7 RFC822.SIZE ${message.length})\r\n${tag} OK\r\n`,
        );
        return;
      }
      const partial = /<0\.(\d+)>/u.exec(command);
      const body = partial ? message.slice(0, Number(partial[1])) : message;
      socket.write(
        `* 1 FETCH (UID 7 BODY[]${partial ? "<0>" : ""} {${body.length}}\r\n${body})\r\n${tag} OK\r\n`,
      );
      return;
    }
    socket.write(`${tag} OK\r\n`);
  });
  const session = await ImapSession.attach(await fake.socket());
  const read = await readImapMessage(session, "INBOX", "7", 1000);
  expect(read.truncated).toBe(true);
  expect(read.size).toBe(message.length);
  expect(read.raw.byteLength).toBe(1000);
  expect(
    fetched.some((command) => command.includes("BODY.PEEK[]<0.1000>")),
  ).toBe(true);
  const small = await readImapMessage(session, "INBOX", "7", 1_000_000);
  expect(small.truncated).toBe(false);
  expect(small.raw.byteLength).toBe(message.length);
  await session.close();
  fake.stop();
});
