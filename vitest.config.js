import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "server", "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: "./wrangler.jsonc"
        },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            ADMIN_TOKEN: "test-admin-token-123456",
            TELEGRAM_BOT_TOKEN: "123456789:AAH_test_bot_token_mock",
            TELEGRAM_STORAGE_CHAT_ID: "-1009876543210"
          }
        }
      })
    ],
    test: {
      include: ["server/test/**/*.spec.js"],
      setupFiles: ["./server/test/setup.js"]
    }
  };
});
