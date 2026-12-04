import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext, OutputChannel, WebviewView } from "vscode";
import { GrokSidebar } from "../src/sidebar";
import { bootWebview, click, dispatch } from "./webview-harness";

const { spawn, createTerminal, show } = vi.hoisted(() => ({
  spawn: vi.fn(),
  createTerminal: vi.fn(),
  show: vi.fn(),
}));
const cliPath = process.execPath;

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn,
}));
vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => key === "cliPath" ? cliPath : fallback,
    }),
  },
  window: { createTerminal },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function bootSidebar(authenticationRequired: boolean) {
  vi.stubGlobal("IS_MARKETPLACE_BUILD", false);
  const webview = bootWebview();
  const logs: string[] = [];
  const sidebar = new GrokSidebar({
    extension: { packageJSON: { version: "1.0.9" } },
    globalState: { update: vi.fn() },
  } as unknown as ExtensionContext, {
    appendLine: (line: string) => logs.push(line),
  } as OutputChannel);
  sidebar["view"] = {
    webview: { postMessage: (msg) => dispatch(webview.window, msg) },
  } as WebviewView;

  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  spawn.mockReturnValue(child);
  child.stdin.on("data", (line) => {
    const { id, method } = JSON.parse(line.toString());
    queueMicrotask(() => {
      if (method === "initialize") {
        child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }) + "\n");
      } else if (method === "session/new") {
        const code = authenticationRequired ? null : 1;
        child.emit("exit", code);
        if (authenticationRequired) {
          const error = { code: -32000, message: "Authentication required" };
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error }) + "\n");
        }
        child.stdout.end();
        child.stdout.once("end", () => child.emit("close", code));
      }
    });
  });

  return { ...webview, sidebar, logs };
}

describe("session startup failures", () => {
  it("restores sign-in after dismissal, keeps the authentication error, and launches grok login", async () => {
    const { sidebar, window, doc, posted, logs } = bootSidebar(true);
    const welcome = doc.getElementById("welcome") as HTMLElement;
    const status = doc.getElementById("welcome-version") as HTMLElement;
    dispatch(window, { type: "connectionState", state: "connected" });
    dispatch(window, { type: "userMessage", text: "Previous chat", chips: [] });
    await vi.waitFor(() => expect(welcome.classList.contains("welcome-dismissed")).toBe(true));

    await sidebar.bootstrapSession();
    await vi.waitFor(() => expect(logs).toContain("grok exited with code null"));

    expect(welcome.hidden).toBe(false);
    expect(welcome.classList.contains("welcome-dismissed")).toBe(false);
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe("Authentication required");
    expect(welcome.textContent).toContain("Sign in to continue");
    expect(doc.getElementById("messages")?.textContent).not.toContain("Grok exited");

    const login = welcome.querySelector('[data-act="runLogin"]')!;
    expect(login.textContent).toContain("grok login");
    click(window, login);
    expect(posted.at(-1)).toEqual({ type: "runGrokLogin" });
    createTerminal.mockReturnValue({ show });
    await sidebar["onMessage"]({ type: "runGrokLogin" });
    expect(createTerminal).toHaveBeenCalledWith({
      name: "Grok Login", shellPath: cliPath, shellArgs: ["login"],
    });
    expect(show).toHaveBeenCalledOnce();
  });

  it("keeps the generic exit message when the CLI exits without an authentication error", async () => {
    const { sidebar, doc } = bootSidebar(false);
    await sidebar.bootstrapSession();

    expect(doc.getElementById("messages")?.textContent)
      .toContain("Grok exited (code 1). Click the new session button to restart.");
    expect(doc.querySelector('[data-act="runLogin"]')).toBeNull();
  });
});
