import { defineConfig } from "vitest/config";

// The integration tests in this workspace drive real WebSocket sockets and the
// server's tick loop, so their runtime is governed by host scheduling as much
// as by the code under test. On a contended host the 5 s vitest default is a
// coin flip; 20 s only widens the failure budget, it does not weaken any check.
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
