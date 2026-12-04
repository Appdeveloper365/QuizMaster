import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Capacitor } from "@capacitor/core";
import "./home/home.css";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);

/* Offline app-shell service worker (PWA installs).
   Registered once here, in the shell, so installing from Home or playing only
   SageStrike still gets offline support — it used to happen inside BrainForge.
   Paths are resolved against document.baseURI so a deploy under a sub-path
   (GitHub Pages /QuizMaster-app/) registers /QuizMaster-app/sw.js, not /sw.js.
   Skipped in dev (Vite already reloads the shell) and on native Android, where
   Capacitor serves assets straight from the APK and WebLLM does its own
   artifact caching — a service worker there would just duplicate gigabytes. */
if (import.meta.env.PROD && "serviceWorker" in navigator && !Capacitor.isNativePlatform()) {
  const swURL = new URL("sw.js", document.baseURI).href;
  const swScope = new URL("./", document.baseURI).href;
  const register = () => navigator.serviceWorker.register(swURL, { scope: swScope }).catch(() => {});
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}
