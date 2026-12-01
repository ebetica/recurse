import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright";

const dir = process.env.RECURSE_MODEL_TRACE_DIR;
let contexts = 0;

export function modelTraceEnv(): Record<string, string> {
  return dir ? { RECURSE_MODEL_TRACE_DIR: dir } : {};
}

async function record(context: BrowserContext, seen: WeakSet<object>) {
  if (!dir || seen.has(context)) return;
  seen.add(context);
  const id = `${process.pid}-${contexts++}`;
  await context.exposeBinding(
    "__recurseModelStep",
    (_source, model: string, instance: string, line: object) => {
      const folder = join(dir, model);
      mkdirSync(folder, { recursive: true });
      const name = `browser-${id}-${instance.replace(/[^\w.-]/g, "_")}`;
      appendFileSync(
        join(folder, `${name}.jsonl`),
        `${JSON.stringify(line)}\n`,
      );
    },
  );
  await context.addInitScript(() => {
    type Frame = (callback: () => void) => number;
    const target = globalThis as unknown as {
      __recurseModelStep: (
        model: string,
        instance: string,
        line: object,
      ) => void;
      requestAnimationFrame: Frame;
      document: {
        addEventListener(
          type: string,
          listener: () => void,
          options: object,
        ): void;
      };
    };
    const record = target.__recurseModelStep;
    const nextFrame: Frame = target.requestAnimationFrame.bind(target);
    let framing = false;
    let quiet = 0;
    const busy = () => (quiet = 0);
    target.requestAnimationFrame = (callback) => {
      busy();
      return nextFrame(callback);
    };
    target.document.addEventListener("scroll", busy, {
      capture: true,
      passive: true,
    });
    const frame = () => {
      if (quiet++ < 10) record("ViewportHolds", "thread", { action: "Frame" });
      nextFrame(frame);
    };
    target.__recurseModelStep = (model, instance, line) => {
      record(model, instance, line);
      if (model !== "ViewportHolds") return;
      busy();
      if (framing) return;
      framing = true;
      nextFrame(frame);
    };
  });
}

function instrument(browser: Browser): Browser {
  const seen = new WeakSet<object>();
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...args);
    await record(context, seen);
    return context;
  };
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => {
    const page = await newPage(...args);
    await record(page.context(), seen);
    return page;
  };
  return browser;
}

if (dir) {
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (...args) => instrument(await launch(...args));
}
