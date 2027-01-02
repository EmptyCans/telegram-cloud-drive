import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach } from "vitest";
import worker from "../src/worker.js";
import { telegramMock } from "./helpers/telegram-mock.js";

// Strict global outbound network guard: every external fetch must be handled by telegramMock
// (and fails immediately if targeting any non-mocked origin or when telegramMock is disabled).
globalThis.fetch = (input, init) => telegramMock.handleFetch(input, init);

beforeEach(async () => {
  await reset();
  worker.__resetTestCaches?.();
  telegramMock.reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

afterEach(() => {
  worker.__resetTestCaches?.();
  telegramMock.reset();
});
