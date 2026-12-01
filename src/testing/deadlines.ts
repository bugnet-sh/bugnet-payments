import { onTestFinished, vi } from "vitest";

// Spies on AbortSignal.timeout for one test and keeps the real signals, so it reads each deadline
export function watchDeadlines(): {
    all(): number[];
    of(signal: AbortSignal | undefined): number | undefined;
} {
    const spy = vi.spyOn(AbortSignal, "timeout");
    onTestFinished(() => spy.mockRestore());
    return {
        all: () => spy.mock.calls.map(([ms]) => ms),
        // The timeout a signal was made with, undefined for one AbortSignal.timeout did not make
        of: (signal) => spy.mock.calls[spy.mock.results.findIndex((r) => r.value === signal)]?.[0],
    };
}
