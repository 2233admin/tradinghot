// The repo's database gate, the way CI runs it: a throwaway database, the suite, and the exit code.
// Usage: node scripts/run-db-tests.mjs
import { execFileSync } from "node:child_process";

execFileSync(process.execPath, [
  "--test-global-setup=tests/databases.ts", "--import", "./tests/databases.ts",
  "--test", "--test-concurrency=6", "--test-timeout=120000", "tests/*.test.ts", "modules/*/tests/*.test.ts",
], { stdio: "inherit" });
