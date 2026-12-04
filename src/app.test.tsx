import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import App from "./App";

/* Shell smoke test — the one thing every release depends on: Home renders both
 * modules and each module actually mounts (and unmounts) inside the shell.
 * AI providers are not exercised here; mounting is the contract. */

let root: Root | null = null;

function mountShell(): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  root.render(createElement(App));
  return host;
}

function cleanup() {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
}

/** Flush React's async work, then click the button whose label matches. */
async function click(host: HTMLElement, label: RegExp): Promise<void> {
  for (let attempt = 0; attempt < 25 && !host.textContent?.match(label); attempt++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const button = [...host.querySelectorAll("button")].find((b) => label.test(b.textContent ?? ""));
  if (!button) throw new Error(`No button matching ${label} — rendered: ${host.textContent?.slice(0, 200)}`);
  button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  for (let attempt = 0; attempt < 25; attempt++) await new Promise((r) => setTimeout(r, 20));
}

afterEach(cleanup);

describe("QuizMaster shell", () => {
  it("lists every module on Home", async () => {
    const host = mountShell();
    // React renders concurrently; give it a tick before reading the DOM.
    for (let attempt = 0; attempt < 25 && !host.textContent; attempt++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    for (const name of ["SageStrike", "BrainForge", "App Info"]) {
      expect(host.textContent).toContain(name);
    }
  });

  it("mounts SageStrike and gets back to Home", async () => {
    const host = mountShell();
    await click(host, /SageStrike/);
    expect(document.body.textContent).toContain("WebLLM");
    const back = [...document.body.querySelectorAll("button")].find((b) => /home/i.test(b.getAttribute("aria-label") ?? b.textContent ?? ""));
    expect(back, "a way back to Home").toBeTruthy();
    back?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    expect(document.body.textContent).toContain("BrainForge");
  });

  it("mounts BrainForge and gets back to Home", async () => {
    const host = mountShell();
    await click(host, /BrainForge/);
    expect(document.body.textContent?.toLowerCase()).toContain("brainforge");
    const back = [...document.body.querySelectorAll("button")].find((b) => /home/i.test(b.getAttribute("aria-label") ?? b.textContent ?? ""));
    expect(back, "a way back to Home").toBeTruthy();
    back?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 40));
    expect(document.body.textContent).toContain("SageStrike");
  });
});
