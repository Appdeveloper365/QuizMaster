import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  // iOS/App Store bundle ID (registered as com.appdeveloper365.quizmaster).
  // NOTE: the checked-in Android project keeps its own package name
  // (com.quizmaster); changing this id does not rewrite android/ unless the
  // Android package is deliberately migrated too.
  appId: "com.appdeveloper365.quizmaster",
  appName: "QuizMaster",
  // The APK/IPA get their own web build (npm run build:app -> dist-app), so the
  // PWA deploy folder and the native apps' bundled assets never overwrite
  // each other.
  webDir: "dist-app",
  server: {
    androidScheme: "https",
    iosScheme: "capacitor",
  },
  android: {
    allowMixedContent: false,
  },
  ios: {
    allowMixedContent: false,
    contentInset: "automatic",
  },
};

export default config;
