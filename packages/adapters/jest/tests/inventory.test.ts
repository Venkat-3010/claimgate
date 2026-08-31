import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClaimgateConfig } from "@claimgate/config";
import type { EvidencePack } from "@claimgate/core";
import { describe, expect, it } from "vitest";
import { createJestAdapter, inventoryTests, isEmptyTestSuite } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "..", "fixtures");

function baseConfig(failOnEmptyTests = true): ClaimgateConfig {
  return {
    version: 1,
    gates: [{ id: "unit-tests", type: "jest", required: true }],
    evidence: { packDir: ".claimgate/packs", retain: 20 },
    policy: {
      bindToHead: true,
      failOnSkippedTests: true,
      failOnDeletedTests: true,
      failOnEmptyTests,
    },
  };
}

function previousPack(testFiles: string[], skippedTests: string[] = []): EvidencePack {
  return {
    schemaVersion: 1,
    id: "previous-pack",
    createdAt: "2026-01-01T00:00:00.000Z",
    git: { head: null, branch: null, dirty: false },
    overall: "pass",
    gates: [],
    baselines: { testFiles, skippedTests },
  };
}

describe("jest adapter inventory", () => {
  it("detects skip forms in false-green fixture", async () => {
    const fixture = join(fixtures, "new-skip");
    const inv = await inventoryTests(fixture, ["**/*.{test,spec}.ts"], ["**/node_modules/**"]);
    expect(inv.testFiles.length).toBeGreaterThan(0);
    expect(inv.skipped.map((s) => s.kind).sort()).toEqual([
      "describe.skip",
      "it.skip",
      "test.skip",
      "xdescribe",
      "xit",
      "xtest",
    ]);
  });

  it("pass fixture has no skips", async () => {
    const fixture = join(fixtures, "pass");
    const inv = await inventoryTests(fixture, ["**/*.{test,spec}.ts"], ["**/node_modules/**"]);
    expect(inv.skipped).toHaveLength(0);
  });

  it("empty fixture has zero test files", async () => {
    const fixture = join(fixtures, "empty");
    const inv = await inventoryTests(fixture, ["**/*.{test,spec}.ts"], ["**/node_modules/**"]);
    expect(inv.testFiles).toHaveLength(0);
  });
});

describe("isEmptyTestSuite", () => {
  it("detects empty inventory", () => {
    expect(isEmptyTestSuite(0, "", "")).toBe(true);
  });

  it("detects jest empty-suite messages", () => {
    expect(isEmptyTestSuite(1, "No tests found, exiting with code 1", "")).toBe(true);
    expect(isEmptyTestSuite(1, "", "Your test suite must contain at least one test.")).toBe(true);
  });

  it("is false for normal output", () => {
    expect(isEmptyTestSuite(2, "Tests: 2 passed, 2 total", "")).toBe(false);
  });
});

describe("jest adapter policy findings", () => {
  it("fails on newly skipped tests", async () => {
    const fixture = join(fixtures, "new-skip");
    const adapter = createJestAdapter();
    const result = await adapter.run({
      root: fixture,
      config: baseConfig(),
      gate: {
        id: "unit-tests",
        type: "jest",
        required: true,
        options: {
          command: "node -e \"process.exit(0)\"",
          testGlobs: ["**/*.{test,spec}.ts"],
        },
      },
      previousPack: null,
    });

    expect(result.status).toBe("fail");
    expect(result.findings.filter((f) => f.code === "skipped_test")).toHaveLength(6);
  });

  it("fails when a test file disappears from the baseline", async () => {
    const fixture = join(fixtures, "deleted-tests");
    const adapter = createJestAdapter();
    const result = await adapter.run({
      root: fixture,
      config: baseConfig(),
      gate: {
        id: "unit-tests",
        type: "jest",
        required: true,
        options: {
          command: "node -e \"process.exit(0)\"",
          testGlobs: ["**/*.{test,spec}.ts"],
        },
      },
      previousPack: previousPack(["gone.test.ts", "remaining.test.ts"]),
    });

    expect(result.status).toBe("fail");
    expect(result.findings).toContainEqual(
      expect.objectContaining({ code: "deleted_test", path: "gone.test.ts" }),
    );
  });

  it("surfaces no_tests instead of test_failure when suite is empty", async () => {
    const fixture = join(fixtures, "empty");
    const adapter = createJestAdapter();
    const result = await adapter.run({
      root: fixture,
      config: baseConfig(true),
      gate: {
        id: "unit-tests",
        type: "jest",
        required: true,
        options: {
          command: "node -e \"console.error('No tests found'); process.exit(1)\"",
          testGlobs: ["**/*.{test,spec}.ts"],
        },
      },
      previousPack: null,
    });

    expect(result.status).toBe("fail");
    expect(result.findings.some((f) => f.code === "no_tests")).toBe(true);
    expect(result.findings.some((f) => f.code === "test_failure")).toBe(false);
  });

  it("ignores empty-suite exit when failOnEmptyTests is false", async () => {
    const fixture = join(fixtures, "empty");
    const adapter = createJestAdapter();
    const result = await adapter.run({
      root: fixture,
      config: baseConfig(false),
      gate: {
        id: "unit-tests",
        type: "jest",
        required: true,
        options: {
          command: "node -e \"console.error('No tests found'); process.exit(1)\"",
          testGlobs: ["**/*.{test,spec}.ts"],
        },
      },
      previousPack: null,
    });

    expect(result.status).toBe("pass");
    expect(result.findings.some((f) => f.code === "no_tests")).toBe(false);
  });
});
