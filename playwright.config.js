import { defineConfig } from "@playwright/test";
const baseURL = "http://127.0.0.1:" + (process.env.UI_TEST_PORT || "8765");
export default defineConfig({
  testDir: "./tests/ui",
  fullyParallel: false,
  workers: 1,
  use: {
    reducedMotion: "reduce",
    baseURL,
    viewport: { width: 1440, height: 900 },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "python3 tests/ui/server.py",
    url: baseURL,
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
});
