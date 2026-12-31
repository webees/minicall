const { defineConfig } = require("@playwright/test");

const preview = process.env.MINICALL_PREVIEW === "1";
const baseURL = preview ? "http://127.0.0.1:4173" : `https://localhost:${process.env.MINICALL_TEST_PORT || 9443}`;

module.exports = defineConfig({
  metadata: { baseURL },
  webServer: preview ? {
    command: "npm --prefix ../web run preview -- --host 127.0.0.1 --port 4173 --strictPort",
    url: baseURL,
    timeout: 15000
  } : undefined,
  testDir: "./e2e",
  testMatch: "**/*.spec.js",
  timeout: 60000,
  expect: { timeout: 30000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: true,
  failOnFlakyTests: true,
  reporter: [["list"]],
  use: {
    locale: "zh-CN",
    baseURL,
    ignoreHTTPSErrors: true,
    permissions: ["microphone"],
    headless: true,
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      args: [
        ...(process.env.MINICALL_TEST_BRIDGE === "1" ? ["--host-resolver-rules=MAP localhost 192.0.2.4"] : []),
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--autoplay-policy=no-user-gesture-required"
      ]
    }
  }
});
