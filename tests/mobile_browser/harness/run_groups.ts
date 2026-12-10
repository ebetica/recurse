import { mkdtemp, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { retire, sweep } from "../../../src/utils/trash";
import { ROOT, startServer, stopServer } from "./backend";
import { liveChildren } from "./children";
import { closeWithRoutes } from "./contexts";
import {
  failurePageSnapshots,
  recordPageSnapshots,
  startPageSnapshots,
} from "./page_snapshots";
import {
  browserProgress,
  setCurrentGroup,
  setCurrentGroupLog,
} from "./group_log";

function showSelectedSubagents(browser: Browser): void {
  const levels = () => {
    const page = globalThis as any;
    if (page.window !== page.window.top) return;
    try {
      const storage = page.localStorage;
      if (storage.getItem("recurse.sidebarOpenLevels") === null)
        storage.setItem("recurse.sidebarOpenLevels", "1");
    } catch {}
  };
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...args);
    await context.addInitScript(levels);
    return context;
  };
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => {
    const page = await newPage(...args);
    await page.context().addInitScript(levels);
    return page;
  };
}

export type BrowserTest = (
  browser: Browser,
  base: string,
  data: string,
  serverPid: number,
) => Promise<void>;

export async function runBrowserTests(
  groups: Array<[string, BrowserTest[]]>,
): Promise<void> {
  if (!(await Bun.file(join(ROOT, "web/dist/app.js")).exists())) {
    console.log("SKIP: build web/dist before the Chromium regression");
    return;
  }
  sweep(join(tmpdir(), ".trash"), 100);
  const coverage = process.env.RECURSE_BROWSER_COVERAGE
    ? new (await import("../coverage_record")).CoverageRecorder(
        process.env.RECURSE_BROWSER_COVERAGE,
      )
    : undefined;
  let total = 0;
  const failures: string[] = [];
  let interrupted = false;
  let activeCleanup: (() => Promise<void>) | undefined;
  const interrupt = () => {
    interrupted = true;
    void activeCleanup?.().catch(() => undefined);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    for (const [label, tests] of groups) {
      if (interrupted) break;
      const groupStarted = performance.now();
      total += tests.length;
      setCurrentGroup(label);
      browserProgress("group-log-open");
      const logDirectory = await mkdtemp(
        join(tmpdir(), "recurse-browser-log-"),
      );
      const logPath = join(logDirectory, `${label}.log`);
      const log = {
        path: logPath,
        file: await open(logPath, "a"),
        readers: [] as Promise<void>[],
      };
      setCurrentGroupLog(log);
      const previousFailures = failures.length;
      let passedTests = 0;
      let passed = false;
      try {
        const server = await startServer();
        let browser: Browser | undefined;
        let cleanupPromise: Promise<void> | undefined;
        const cleanup = () =>
          (cleanupPromise ??= (async () => {
            browserProgress("browser-close");
            await browser?.close().catch(() => undefined);
            await stopServer(server);
          })());
        try {
          browserProgress(`browser-launch server_pid=${server.process.pid}`);
          browser = await chromium.launch({
            headless: true,
            ignoreDefaultArgs:
              label === "live-tools" || label === "thinking"
                ? ["--hide-scrollbars"]
                : undefined,
            handleSIGINT: false,
            handleSIGTERM: false,
          });
          activeCleanup = cleanup;
          coverage?.instrument(browser);
          showSelectedSubagents(browser);
          recordPageSnapshots(browser);
          for (const test of tests) {
            if (interrupted) break;
            try {
              browserProgress(
                `test:${test.name} server_pid=${server.process.pid}`,
              );
              startPageSnapshots();
              await test(browser, server.base, server.data, server.process.pid);
              console.log(`PASS: ${label}/${test.name}`);
              passedTests++;
            } catch (error) {
              failures.push(
                `${label}/${test.name}: ${error instanceof Error ? error.stack : error}`,
              );
              console.error(`FAIL: ${label}/${test.name}`);
              console.error(error);
              for (const line of await failurePageSnapshots(browser))
                console.error(`Failure snapshot: ${line}`);
            } finally {
              browserProgress(`test-cleanup:${test.name}`);
              await coverage?.flush();
              for (const context of browser.contexts()) {
                try {
                  await closeWithRoutes(context);
                } catch (error) {
                  failures.push(`${label}/${test.name} cleanup: ${error}`);
                  console.error(`FAIL: ${label}/${test.name} cleanup`, error);
                }
              }
            }
          }
        } finally {
          await cleanup();
          activeCleanup = undefined;
          browserProgress("coverage-finish");
          await coverage?.finishGroup(
            label,
            !interrupted &&
              failures.length === previousFailures &&
              passedTests === tests.length,
          );
        }
        passed = !interrupted && failures.length === previousFailures;
      } finally {
        setCurrentGroupLog(undefined);
        try {
          browserProgress("server-log-drain");
          const reads = await Promise.allSettled(log.readers);
          const failed = reads.find((read) => read.status === "rejected");
          if (failed?.status === "rejected") throw failed.reason;
        } catch (error) {
          passed = false;
          throw error;
        } finally {
          await log.file.close();
          if (passed) retire(logDirectory, join(tmpdir(), ".trash"));
          else console.error(`Browser server log: ${logPath}`);
          console.log(
            `Group timing: ${JSON.stringify({ name: label, seconds: (performance.now() - groupStarted) / 1000 })}`,
          );
        }
      }
    }
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  if (interrupted) throw Error("Browser suite interrupted");
  for (const { pid, argv } of await liveChildren()) {
    failures.push(
      `worker child still running after its last group: ${pid} ${argv}`,
    );
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  if (failures.length)
    throw new Error(`FAILURES (${failures.length})\n${failures.join("\n")}`);
  console.log(`PASS: all ${total} browser tests`);
}
