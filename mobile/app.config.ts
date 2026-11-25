export default {
  expo: {
    name: "Enxame",
    slug: "enxame",
    version: "0.1.0",
    orientation: "default",
    scheme: "enxame",
    icon: "./assets/icon.png",
    userInterfaceStyle: "automatic",
    platforms: ["android", "ios"],
    plugins: [
      [
        "expo-camera",
        {
          cameraPermission: "A câmera lê o QR Code de pareamento v2 com o servidor Enxame.",
          microphonePermission: false,
          recordAudioAndroid: false,
        },
      ],
      "expo-secure-store",
    ],
    ios: {
      supportsTablet: true,
      bundleIdentifier: "org.selfstream.enxame",
    },
    android: {
      package: "org.selfstream.enxame",
      edgeToEdgeEnabled: true,
      adaptiveIcon: {
        foregroundImage: "./assets/adaptive-icon.png",
        backgroundColor: "#0f1217",
      },
      blockedPermissions: ["android.permission.RECORD_AUDIO"],
      intentFilters: [
        {
          action: "VIEW",
          data: [{ scheme: "enxame", host: "pair" }],
          category: ["BROWSABLE", "DEFAULT"],
        },
        {
          action: "VIEW",
          data: [{ scheme: "magnet" }],
          category: ["BROWSABLE", "DEFAULT"],
        },
      ],
    },
    extra: {
      demoMode: process.env.DEMO_MODE === "1",
      appFlavor: process.env.APP_FLAVOR || "store",
      repositoryUrl: "https://github.com/BarretoDiego/enxame",
      license: "GNU AGPL-3.0-or-later",
    },
  },
};
