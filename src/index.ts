#!/usr/bin/env node
import { runMailImapMcp } from "./server.js";

runMailImapMcp().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});
