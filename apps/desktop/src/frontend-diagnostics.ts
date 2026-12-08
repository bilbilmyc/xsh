/**
 * Frontend diagnostics reporting.
 *
 * Errors that never reach a React error boundary — failing event handlers,
 * timers, promise rejections — used to disappear without a trace. This module
 * forwards them to the Rust log through a narrow command, de-duplicated so a
 * component that re-throws on every render cannot flood the log file.
 *
 * The transporter is an injectable seam: the plain Node test runner has no
 * Tauri IPC, so tests swap it out instead of mocking the whole `api` module.
 */

/** Cap on distinct messages reported per session. */
export const MAX_REPORTED_MESSAGES = 40;

/** Longest message accepted by the backend command, mirroring `report_frontend_error`. */
export const MAX_MESSAGE_BYTES = 8 * 1024;

export interface ReportState {
  reported: Set<string>;
}

export function createReportState(): ReportState {
  return { reported: new Set() };
}

/**
 * Decide whether a report should be sent.
 *
 * Returns the key to remember when it should, or `null` when the message is
 * empty, oversized, or already reported. Oversized messages are dropped rather
 * than truncated: a runaway error loop should not be able to fill the log.
 */
export function shouldReport(
  state: ReportState,
  level: string,
  message: string,
  stack?: string,
): string | null {
  const trimmed = message.trim();
  if (!trimmed) return null;
  const total = trimmed.length + (stack?.length ?? 0);
  if (total > MAX_MESSAGE_BYTES) return null;

  const key = `${level}:${trimmed}`;
  if (state.reported.has(key)) return null;
  if (state.reported.size >= MAX_REPORTED_MESSAGES) return null;
  state.reported.add(key);
  return key;
}

type Transporter = (level: string, message: string, stack?: string) => Promise<unknown>;

/** The real transport is bound lazily so this module stays importable in tests. */
let transporter: Transporter | null = null;

/** Wire the Tauri command once at startup. */
export function setTransporter(next: Transporter): void {
  transporter = next;
}

const shared = createReportState();

/**
 * Report a diagnostic once per session, swallowing any transport failure so
 * diagnostics never become the thing that breaks the app.
 */
export function reportFrontendError(level: string, message: string, stack?: string): void {
  if (!shouldReport(shared, level, message, stack)) return;
  if (!transporter) return;
  void transporter(level, message.trim(), stack).catch(() => undefined);
}

/**
 * Catch errors that never reach React. Without this the only trace of a broken
 * async path is a silent no-op.
 */
export function installGlobalErrorHandlers(): void {
  window.addEventListener("error", (event) => {
    const error = event.error instanceof Error ? event.error : null;
    reportFrontendError(
      "error",
      error?.message ?? String(event.message ?? "unknown error"),
      error?.stack,
    );
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const error = reason instanceof Error ? reason : null;
    reportFrontendError(
      "error",
      error?.message ?? `未处理的 Promise 拒绝：${String(reason)}`,
      error?.stack,
    );
  });
}
