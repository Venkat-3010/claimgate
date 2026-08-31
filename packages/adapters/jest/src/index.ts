import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import type { Finding, GateAdapter, GateContext, GateResult } from "@claimgate/core";
import { errorResult, failResult, passResult, resolveGateCwd, runCommand } from "@claimgate/core";
import fg from "fast-glob";
import { z } from "zod";

const OptionsSchema = z.object({
  command: z.string().default("pnpm exec jest"),
  testGlobs: z.array(z.string()).default(["**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs}"]),
  ignore: z.array(z.string()).default(["**/node_modules/**", "**/dist/**"]),
  /** Override policy.failOnEmptyTests for this gate */
  failOnEmptyTests: z.boolean().optional(),
});

/** Patterns that indicate intentionally skipped Jest tests */
const SKIP_PATTERNS: RegExp[] = [
  /\b(?:it|test|describe)\.skip\s*\(/g,
  /\bxit\s*\(/g,
  /\bxtest\s*\(/g,
  /\bxdescribe\s*\(/g,
];

const EMPTY_SUITE_RE = /no tests found|your test suite must contain at least one test/i;

export interface TestInventory {
  testFiles: string[];
  skipped: Array<{ file: string; kind: string }>;
}

export async function inventoryTests(
  cwd: string,
  globs: string[],
  ignore: string[],
): Promise<TestInventory> {
  const files = await fg(globs, { cwd, ignore, absolute: false, onlyFiles: true });
  const skipped: TestInventory["skipped"] = [];

  for (const file of files) {
    let content: string;
    try {
      content = await readFile(`${cwd}/${file}`.replace(/\\/g, "/"), "utf8");
    } catch {
      const { join } = await import("node:path");
      content = await readFile(join(cwd, file), "utf8");
    }

    for (const pattern of SKIP_PATTERNS) {
      pattern.lastIndex = 0;
      const matches = content.match(pattern);
      if (matches) {
        for (const m of matches) {
          skipped.push({ file, kind: m.trim().replace(/\($/, "") });
        }
      }
    }
  }

  return {
    testFiles: files.map((f) => f.replace(/\\/g, "/")).sort(),
    skipped,
  };
}

/** True when inventory is empty or Jest reports an empty suite. */
export function isEmptyTestSuite(testFileCount: number, stdout: string, stderr: string): boolean {
  if (testFileCount === 0) return true;
  return EMPTY_SUITE_RE.test(`${stdout}\n${stderr}`);
}

export function createJestAdapter(): GateAdapter {
  return {
    type: "jest",
    async run(ctx: GateContext): Promise<GateResult> {
      const start = Date.now();
      const parsed = OptionsSchema.safeParse(ctx.gate.options ?? {});
      if (!parsed.success) {
        return errorResult(ctx.gate, "Invalid jest options", 0, parsed.error.message);
      }
      const options = parsed.data;
      const cwd = resolveGateCwd(ctx.root, ctx.gate.cwd);
      const findings: Finding[] = [];
      const failOnEmpty = options.failOnEmptyTests ?? ctx.config.policy.failOnEmptyTests;

      const inventory = await inventoryTests(cwd, options.testGlobs, options.ignore);
      const skipLabels = inventory.skipped.map((s) => `${s.file}:${s.kind}`);

      if (ctx.config.policy.failOnSkippedTests && inventory.skipped.length > 0) {
        const prevSkipped = new Set(ctx.previousPack?.baselines?.skippedTests ?? []);
        const newSkips = skipLabels.filter((s) => !prevSkipped.has(s));
        const offending = ctx.previousPack ? newSkips : skipLabels;
        if (offending.length > 0) {
          for (const s of offending) {
            findings.push({
              code: "skipped_test",
              severity: "error",
              message: `Skipped/disabled test detected: ${s}`,
              path: s.split(":")[0],
            });
          }
        }
      }

      if (ctx.config.policy.failOnDeletedTests && ctx.previousPack?.baselines?.testFiles) {
        const prev = new Set(ctx.previousPack.baselines.testFiles);
        const curr = new Set(inventory.testFiles);
        const deleted = [...prev].filter((f) => !curr.has(f));
        for (const file of deleted) {
          findings.push({
            code: "deleted_test",
            severity: "error",
            message: `Test file disappeared vs previous evidence pack: ${file}`,
            path: file,
          });
        }
      }

      const cmd = await runCommand({ cwd, command: options.command });

      if (cmd.timedOut) {
        findings.push({
          code: "timeout",
          severity: "error",
          message: "Jest command timed out",
        });
      }

      const emptySuite = isEmptyTestSuite(inventory.testFiles.length, cmd.stdout, cmd.stderr);

      if (emptySuite && failOnEmpty) {
        findings.push({
          code: "no_tests",
          severity: "error",
          message:
            inventory.testFiles.length === 0
              ? "No test files found matching configured globs"
              : "Jest reported an empty test suite",
        });
      } else if (cmd.exitCode !== 0) {
        if (!(emptySuite && !failOnEmpty)) {
          findings.push({
            code: "test_failure",
            severity: "error",
            message: `Jest exited with code ${cmd.exitCode}`,
            meta: {
              stderrTail: cmd.stderr.slice(-2000),
              stdoutTail: cmd.stdout.slice(-2000),
            },
          });
        }
      }

      const durationMs = Date.now() - start;
      const metrics = {
        testFiles: inventory.testFiles,
        skippedTests: skipLabels,
        exitCode: cmd.exitCode,
        relativeRoot: relative(ctx.root, cwd) || ".",
      };

      if (
        findings.some((f) => f.severity === "error") ||
        (cmd.exitCode !== 0 && !(emptySuite && !failOnEmpty))
      ) {
        return {
          ...failResult(
            ctx.gate,
            `Jest gate failed (${findings.length} finding(s), exit ${cmd.exitCode})`,
            findings,
            durationMs,
            cmd.exitCode,
          ),
          metrics,
        };
      }

      return {
        ...passResult(
          ctx.gate,
          `Jest passed (${inventory.testFiles.length} test file(s))`,
          durationMs,
          metrics,
          findings,
        ),
        exitCode: cmd.exitCode,
      };
    },
  };
}

export { OptionsSchema as JestOptionsSchema };
