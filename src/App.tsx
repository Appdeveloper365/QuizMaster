import { useEffect, useRef, useState } from "react";
import { App as CapacitorApp } from "@capacitor/app";
import Home from "./home/Home";
import Forge from "./modules/forge/App";
import AppInfo from "./modules/info/App";
import ErrorBoundary from "./components/ErrorBoundary";
import { registerModelCacheCleanup } from "@/shared/modelCache";

type ModuleId = "forge" | "info";

// Browser-/status-bar tint per shell so the Android chrome matches each module's background.
const THEME_COLORS: Record<ModuleId | "home", string> = {
  home: "#10131b",
  forge: "#070714",
  info: "#10131b",
};

// Browser tab / recents title per shell so the tab bar always names the module.
const TITLES: Record<ModuleId | "home", string> = {
  home: "QuizMaster — AI Trivia",
  forge: "Quiz — QuizMaster",
  info: "App Info — QuizMaster",
};

export default function App() {
  // Remember which module is open so an in-place "Restart AI engine" page
  // reload lands back in the same module (and re-runs its model preload).
  const [moduleId, setModuleId] = useState<ModuleId | null>(() => {
    try {
      const saved = sessionStorage.getItem("qm.module");
      return saved === "forge" || saved === "info" ? (saved as ModuleId) : null;
    } catch {
      return null;
    }
  });
  const moduleIdRef = useRef<ModuleId | null>(null);
  moduleIdRef.current = moduleId;

  useEffect(() => {
    try {
      if (moduleId) sessionStorage.setItem("qm.module", moduleId);
      else sessionStorage.removeItem("qm.module");
    } catch { /* private contexts */ }
  }, [moduleId]);

  useEffect(() => {
    const key = moduleId ?? "home";
    const color = THEME_COLORS[key];
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", color);
    // Match the page background to the module so the area below short pages
    // (e.g. headless simulator rendering) never flashes white.
    document.body.style.background = color;
    document.title = TITLES[key];
  }, [moduleId]);

  // Android hardware back button: return from a module to Home instead of closing the app.
  useEffect(() => {
    let removed = false;
    let handle: { remove: () => void } | null = null;
    void CapacitorApp.addListener("backButton", () => {
      if (moduleIdRef.current) setModuleId(null);
    }).then((h) => {
      if (removed) h.remove();
      else handle = h;
    });
    return () => {
      removed = true;
      handle?.remove();
    };
  }, []);

  // On-device model weights are session-scoped: they are deleted when the
  // app is really closed (pagehide, non-bfcache) so the browser cache never
  // accumulates gigabytes of stale model files. In-app navigation between
  // modules keeps the resident engine and its cache untouched.
  useEffect(() => registerModelCacheCleanup(), []);

  return (
    <ErrorBoundary key={moduleId ?? "home"} onReset={() => setModuleId(null)}>
      {moduleId === "forge" ? (
        <Forge onBack={() => setModuleId(null)} />
      ) : moduleId === "info" ? (
        <AppInfo onBack={() => setModuleId(null)} />
      ) : (
        <Home onEnter={(id) => setModuleId(id as ModuleId)} />
      )}
    </ErrorBoundary>
  );
}
