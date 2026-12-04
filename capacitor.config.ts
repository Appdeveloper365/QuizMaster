import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.quizmaster",
  appName: "QuizMaster",
  // The APK gets its own web build (npm run build:app -> dist-app), so the PWA
  // deploy folder and the APK's bundled assets never overwrite each other.
  webDir: "dist-app",
  server: {
    androidScheme: "https",
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;
