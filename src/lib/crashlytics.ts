import {Capacitor} from "@capacitor/core";
import {Preferences} from "@capacitor/preferences";
import type {CustomKeyAndValue, StackFrame} from "@capacitor-firebase/crashlytics";
import {maskUrl} from "./http.js";

/**
 * Firebase Crashlytics (same Firebase project as analytics) - **Android and iOS release/device builds only**.
 * Meant for bugs that only happen on device (native HTTP, WebView quirks), so it is a no-op in the browser
 * and in `vite dev` (also with live reload on device).
 *
 * JS errors are recorded as non-fatal exceptions; native crashes are collected by the SDK itself.
 * Never send personal data: no user id, login, password, cookies, SSO tokens or response bodies -
 * every message and URL goes through {@link scrub}.
 * Follows the same opt-out as analytics (`analytics` preference, applied by `ScreenTracker`).
 *
 * Kept free of `client/` and `preferences.ts` imports - it is used from `client/` itself.
 */
const native = Capacitor.isNativePlatform() && !import.meta.env.DEV;
const plugin = () => import("@capacitor-firebase/crashlytics").then(module => module.FirebaseCrashlytics);

/** Same key as `lib/analytics.ts` - `"false"` means opted out. */
const CONSENT_KEY = "analytics";
/** Crashlytics keeps only a few non-fatals per session - don't waste them on repeats. */
const MAX_REPORTS = 20;
const MAX_QUEUE = 10;

type Context = Record<string, string | number | boolean | undefined>;
interface Report {
  message: string;
  stacktrace?: StackFrame[];
  keys: CustomKeyAndValue[];
}

/** `null` until the stored consent is known - reports wait in {@link queue} until then. */
let enabled: boolean | null = null;
const queue: Report[] = [];
const seenErrors = new WeakSet<object>();
const seenMessages = new Set<string>();
let reports = 0;

const run = async (action: string, call: (crashlytics: Awaited<ReturnType<typeof plugin>>) => Promise<void>) => {
  try {
    await call(await plugin());
  } catch (error) {
    console.warn(`Crashlytics: could not ${action}`, error);
  }
};

/** Numeric ids and id lists (`123`, `0,1,2`), login-like ids (`1234567u`) and hex/UUID ids. */
const isIdSegment = (segment: string) => /^\d[\d,]*[a-z]?$/i.test(segment) || /^[0-9a-f-]{16,}$/i.test(segment);

/**
 * URL without anything that identifies the user: SSO tokens masked ({@link maskUrl}), id path segments
 * (account/user/message ids, see {@link isIdSegment}) and the `Auth/UserInfo/<login>` segment replaced by `:id`, query values dropped.
 */
const scrubUrl = (url: string) => {
  const masked = maskUrl(url);
  try {
    const parsed = new URL(masked);
    const path = parsed.pathname
      .split("/")
      .map((segment, index, all) => (isIdSegment(segment) || all[index - 1] === "UserInfo" ? ":id" : segment))
      .join("/");
    const query = [...parsed.searchParams.keys()].join("&");
    return `${parsed.origin}${path.replaceAll("%E2%80%A6", "…")}${query ? `?${query}` : ""}`;
  } catch {
    return masked;
  }
};

/** Scrubs every URL of a text ({@link scrubUrl}) and drops e-mail-like strings (logins). */
const scrub = (text: string) => text
  .replace(/https?:\/\/[^\s"'<>]+/g, scrubUrl)
  .replace(/[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}/gi, "<email>")
  .slice(0, 1000);

/**
 * V8 (`at fn (url:1:2)`) and WebKit (`fn@url:1:2`) stack lines -> Crashlytics frames.
 * The bundle is minified (everything on line 1), so the column is kept in the file name (`/assets/index-x.js:1234`)
 * for source map lookups. Only bundle paths are kept - the origin is the app's own WebView host.
 */
const parseStack = (stack?: string): StackFrame[] | undefined => {
  if (!stack) return undefined;
  const frames: StackFrame[] = [];
  for (const line of stack.split("\n")) {
    const match = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line) ?? /^(.*?)@(.+?):(\d+):(\d+)$/.exec(line.trim());
    if (!match) continue;
    const file = match[2].replace(/^[a-z-]+:\/\/[^/]+/i, "").replace(/[?#].*$/, "");
    frames.push({functionName: match[1] || "<anonymous>", fileName: `${file}:${match[4]}`, lineNumber: Number(match[3])});
  }
  return frames.length ? frames.slice(0, 50) : undefined;
};

const key = (name: string, value: string | number | boolean): CustomKeyAndValue =>
  typeof value === "number"
    ? {key: name, value, type: Number.isInteger(value) ? "long" : "double"}
    : typeof value === "boolean"
      ? {key: name, value, type: "boolean"}
      : {key: name, value: scrub(value), type: "string"};

/** Reports go out one by one - on iOS the keys are set globally right before each one. */
let sending = Promise.resolve();

const send = (report: Report) => {
  sending = sending.then(() => run("record an error", async crashlytics => {
    // iOS ignores `keysAndValues` when a stacktrace is given - set them as (latest error) custom keys instead
    if (Capacitor.getPlatform() === "ios" && report.stacktrace) {
      for (const entry of report.keys) await crashlytics.setCustomKey(entry);
    }
    await crashlytics.recordException(report);
  }));
};

const flush = () => {
  const pending = queue.splice(0);
  if (enabled) for (const report of pending) void send(report);
};

/** Fields of the app's own error classes - read by shape, so `client/` does not have to be imported. */
const errorContext = (error: unknown): Context => {
  if (!(error instanceof Error)) return {type: typeof error};
  const fields = error as Error & {url?: unknown; kind?: unknown; status?: unknown; code?: unknown};
  return {
    type: error.name,
    url: typeof fields.url === "string" ? fields.url : undefined,
    kind: typeof fields.kind === "string" ? fields.kind : undefined,
    status: typeof fields.status === "number" ? fields.status : undefined,
    code: typeof fields.code === "string" ? fields.code : undefined,
    cause: error.cause instanceof Error ? `${error.cause.name}: ${error.cause.message}` : undefined,
  };
};

/** Errors that say nothing about a bug: aborted requests and requests made while offline. */
const isNoise = (error: unknown) => {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "RequestError" && (error as Error & {kind?: string}).kind === "network")
    return typeof navigator !== "undefined" && navigator.onLine === false;
  return false;
};

/**
 * Records `error` as a non-fatal exception. `source` says where it was caught (`window`, `react`, `query`,
 * `auth`, `messagesSession`...), `context` adds keys - pass no personal data, strings are scrubbed anyway.
 * Each error object and each distinct message is sent once.
 */
const reportError = (error: unknown, source: string, context: Context = {}) => {
  if (!native || isNoise(error)) return;
  if (typeof error === "object" && error !== null) {
    if (seenErrors.has(error)) return;
    seenErrors.add(error);
  }
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const message = scrub(raw);
  const details = errorContext(error);
  // Same message from another endpoint (e.g. "Request failed with 500") is a different problem
  const fingerprint = `${source}|${message}|${typeof details.url === "string" ? scrubUrl(details.url) : (context.resource ?? "")}`;
  if (seenMessages.has(fingerprint) || reports >= MAX_REPORTS) return;
  seenMessages.add(fingerprint);
  reports++;

  const keys = Object.entries({
    source,
    platform: Capacitor.getPlatform(),
    appVersion: __APP_VERSION__,
    route: typeof location !== "undefined" ? location.pathname : undefined,
    online: typeof navigator !== "undefined" ? navigator.onLine : undefined,
    ...details,
    ...context,
  }).flatMap(([name, value]) => (value === undefined ? [] : [key(name, value)]));
  const report: Report = {message, keys, stacktrace: parseStack(error instanceof Error ? error.stack : undefined)};

  if (enabled === null) {
    if (queue.length < MAX_QUEUE) queue.push(report);
  } else if (enabled) void send(report);
};

/** Applies the analytics opt-out to Crashlytics (persisted natively) - call whenever the setting is known/changes. */
const setCrashReportingEnabled = (value: boolean) => {
  if (!native) return;
  enabled = value;
  void run("change collection", crashlytics => crashlytics.setEnabled({enabled: value}));
  flush();
};

let installed = false;

/**
 * Global handlers for uncaught errors and rejections - call once at start-up.
 * Reads the stored consent right away, so early errors are not lost while React mounts.
 */
const installCrashReporting = () => {
  if (!native || installed) return;
  installed = true;
  void run("set static keys", async crashlytics => {
    await crashlytics.setCustomKey({key: "platform", value: Capacitor.getPlatform(), type: "string"});
    await crashlytics.setCustomKey({key: "appVersion", value: __APP_VERSION__, type: "string"});
  });
  Preferences.get({key: CONSENT_KEY})
    .then(({value}) => {
      if (enabled === null) setCrashReportingEnabled(value !== "false");
    })
    .catch(() => {});

  window.addEventListener("error", event => {
    // Resource load failures (`<img>` etc.) and opaque cross-origin "Script error." carry no information
    if (!(event instanceof ErrorEvent) || (!event.error && event.message === "Script error.")) return;
    reportError(event.error ?? event.message, "window", {
      file: event.filename ? event.filename.replace(/^[a-z-]+:\/\/[^/]+/i, "") : undefined,
      line: event.lineno || undefined,
    });
  });
  window.addEventListener("unhandledrejection", event => reportError(event.reason, "unhandledRejection"));
};

export {installCrashReporting, reportError, setCrashReportingEnabled, scrub, parseStack};
