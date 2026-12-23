/**
 * E2E tests for the SageStrike provider picker and the OpenRouter key
 * "save for future play" flow:
 *  1. The picker offers only WebLLM and OpenRouter — no removed cloud
 *     provider is rendered anywhere.
 *  2. The OpenRouter panel offers the disclaimer checkbox "Save API key
 *     locally for future play?" and checking it actually persists the key
 *     in localStorage (survives an app restart / remount).
 *  3. Unchecking it removes the key from localStorage (kept for the session).
 *  4. A provider value saved by an older build that no longer exists
 *     migrates to the default.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import App from "./App";

const KEY = "sagestrike.openrouter.key";
const SETTINGS = "sagestrike.ai.v1";
const TEST_KEY = "sk-or-e2e-test-123";

let root: Root | null = null;
let host: HTMLElement;

function mountStrike(): HTMLElement {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  root.render(createElement(App, { onBack: () => undefined }));
  return host;
}

function cleanup() {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
}

async function settle(ms = 40): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

function button(label: RegExp): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll("button")].find((b) =>
    label.test((b.textContent ?? "").trim())
  );
}

/** Type into a React-controlled input (jsdom needs the native setter). */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(cleanup);

describe("SageStrike providers", () => {
  it("offers only WebLLM and OpenRouter", async () => {
    mountStrike();
    await settle();
    // The remaining providers are still there.
    expect(button(/^WebLLM$/)).toBeTruthy();
    expect(button(/^OpenRouter$/)).toBeTruthy();
    // No sign-in provider from a removed cloud service is rendered.
    expect([...document.body.querySelectorAll("button")].some((b) =>
      /sign in/i.test((b.textContent ?? "").trim())
    )).toBe(false);
  });

  it("migrates an obsolete saved provider selection to the default", async () => {
    localStorage.setItem(
      SETTINGS,
      JSON.stringify({ provider: "obsolete-cloud", webllmModel: "Qwen3-1.7B-q4f16_1-MLC" })
    );
    mountStrike();
    await settle();
    // WebLLM is the active provider after the migration.
    expect(button(/^WebLLM$/)).toBeTruthy();
    expect(button(/^OpenRouter$/)).toBeTruthy();
  });

  it("saves the OpenRouter key when the disclaimer checkbox is checked, and reloads it", async () => {
    mountStrike();
    await settle();

    // Switch to OpenRouter.
    button(/^OpenRouter$/)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    // The disclaimer is shown.
    expect(document.body.textContent).toContain(
      "Save API key locally for future play?"
    );

    // Type the key, then check the box.
    const keyInput = document.body.querySelector(
      'input[placeholder*="OpenRouter API key"]'
    ) as HTMLInputElement;
    expect(keyInput).toBeTruthy();
    typeInto(keyInput, TEST_KEY);
    await settle();

    const checkbox = [...document.body.querySelectorAll('input[type="checkbox"]')]
      .find((c) =>
        /save api key locally/i.test(
          c.closest("label")?.textContent ?? ""
        )
      ) as HTMLInputElement;
    expect(checkbox, "save-key checkbox next to the disclaimer").toBeTruthy();
    checkbox.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    // The key is persisted in localStorage and rememberKey is on.
    expect(localStorage.getItem(KEY)).toBe(TEST_KEY);
    const settings = JSON.parse(localStorage.getItem(SETTINGS)!);
    expect(settings.rememberKey).toBe(true);

    // "Future play": remount (simulates an app restart) — the key comes back.
    cleanup();
    mountStrike();
    await settle();
    button(/^OpenRouter$/)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    const reloaded = document.body.querySelector(
      'input[placeholder*="OpenRouter API key"]'
    ) as HTMLInputElement;
    expect(reloaded.value).toBe(TEST_KEY);
    const reloadedBox = [...document.body.querySelectorAll('input[type="checkbox"]')]
      .find((c) => /save api key locally/i.test(c.closest("label")?.textContent ?? ""));
    expect((reloadedBox as HTMLInputElement).checked).toBe(true);
  });

  it("removes the persisted key when the checkbox is unchecked", async () => {
    mountStrike();
    await settle();
    button(/^OpenRouter$/)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    const keyInput = document.body.querySelector(
      'input[placeholder*="OpenRouter API key"]'
    ) as HTMLInputElement;
    typeInto(keyInput, TEST_KEY);
    await settle();

    const checkbox = [...document.body.querySelectorAll('input[type="checkbox"]')]
      .find((c) => /save api key locally/i.test(c.closest("label")?.textContent ?? "")) as HTMLInputElement;
    checkbox.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(localStorage.getItem(KEY)).toBe(TEST_KEY);

    // Uncheck — the key must leave localStorage (session-only from here on).
    checkbox.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBe(TEST_KEY);
    const settings = JSON.parse(localStorage.getItem(SETTINGS)!);
    expect(settings.rememberKey).toBe(false);
  });

  it("saves the key with the visible Save key button", async () => {
    mountStrike();
    await settle();
    button(/^OpenRouter$/)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    // The Save key button is visible even before any key is typed (disabled).
    const saveButton = button(/^Save key$/);
    expect(saveButton, "visible Save key button").toBeTruthy();
    expect((saveButton as HTMLButtonElement).disabled).toBe(true);

    // Type the key — the button becomes clickable.
    const keyInput = document.body.querySelector(
      'input[placeholder*="OpenRouter API key"]'
    ) as HTMLInputElement;
    typeInto(keyInput, TEST_KEY);
    await settle();
    const enabled = button(/^Save key$/) as HTMLButtonElement;
    expect(enabled.disabled).toBe(false);

    // Click it — the key is persisted and rememberKey turns on.
    enabled.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(localStorage.getItem(KEY)).toBe(TEST_KEY);
    const settings = JSON.parse(localStorage.getItem(SETTINGS)!);
    expect(settings.rememberKey).toBe(true);

    // The button now confirms the key is saved and is no longer clickable.
    const saved = button(/Key saved on this device/);
    expect(saved, "saved-state confirmation").toBeTruthy();
    expect((saved as HTMLButtonElement).disabled).toBe(true);

    // Remount (simulated restart) — the key reloads.
    cleanup();
    mountStrike();
    await settle();
    button(/^OpenRouter$/)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    const reloaded = document.body.querySelector(
      'input[placeholder*="OpenRouter API key"]'
    ) as HTMLInputElement;
    expect(reloaded.value).toBe(TEST_KEY);
  });
});