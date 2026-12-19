import { mkdtempSync } from "node:fs";

// Darwin's sockaddr_un has 104 bytes for the path, including the terminator. CODEX_HOME
// needs room for the control directory, socket name and the fake's atomic bind suffix.
export const socketFixture = (): string => mkdtempSync("/tmp/oh-sock-");
