import { env } from "node:process";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import plugin from "./test-honesty.js";

// Vitest picks the file up in a repo, and node --test runs it on its own
const { describe, it } = env.VITEST ? await import("vitest") : await import("node:test");
RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({
    languageOptions: { parser: tseslint.parser, ecmaVersion: "latest", sourceType: "module" },
});

const testFile = "src/thing.test.ts";

function run(name, cases) {
    const filename = (item) => ({ filename: testFile, ...item });
    tester.run(name, plugin.rules[name], {
        valid: cases.valid.map((code) => filename(typeof code === "string" ? { code } : code)),
        invalid: cases.invalid.map(filename),
    });
}

run("no-wall-clock-assert", {
    valid: [
        `it("waits at least the delay", async () => {
            const started = Date.now();
            await run();
            expect(Date.now() - started).toBeGreaterThanOrEqual(50);
        });`,
        `it("fires the deadline on a fake clock", async () => {
            vi.useFakeTimers();
            const started = Date.now();
            vi.advanceTimersByTime(1000);
            expect(Date.now() - started).toBeLessThan(1500);
        });`,
        `beforeEach(() => {
            vi.useFakeTimers();
        });
        it("ends in time", () => {
            const started = Date.now();
            tick();
            expect(Date.now() - started).toBeLessThan(10);
        });`,
        `describe("deadline", () => {
            beforeEach(() => {
                vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
            });
            it("ends in time", () => {
                const started = Date.now();
                expect(Date.now() - started).toBeLessThan(10);
            });
        });`,
        `it("compares two stored times", () => {
            expect(deadline - start).toBeLessThan(5);
        });`,
        `it("checks a measured value from a helper", async () => {
            const took = await measure();
            expect(took).toBeLessThan(5);
        });`,
    ],
    invalid: [
        {
            code: `it("returns fast", async () => {
                const started = Date.now();
                await run();
                expect(Date.now() - started).toBeLessThan(1500);
            });`,
            errors: [{ messageId: "elapsed" }],
        },
        {
            code: `it("returns fast", async () => {
                const started = performance.now();
                await run();
                const took = performance.now() - started;
                expect(took).toBeLessThanOrEqual(100);
            });`,
            errors: [{ messageId: "elapsed" }],
        },
        {
            code: `it("returns fast", async () => {
                const started = Date.now();
                await run();
                expect(Date.now() - started!).not.toBeGreaterThan(1500);
            });`,
            errors: [{ messageId: "elapsed" }],
        },
        {
            code: `it("uses a fake clock", () => {
                vi.useFakeTimers();
            });
            it("returns fast", async () => {
                const started = Date.now();
                await run();
                expect(Date.now() - started).toBeLessThan(10);
            });`,
            errors: [{ messageId: "elapsed" }],
        },
        {
            code: `it("fakes only the interval", async () => {
                vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
                const started = Date.now();
                await run();
                expect(Date.now() - started).toBeLessThan(10);
            });`,
            errors: [{ messageId: "elapsed" }],
        },
    ],
});

run("no-fixed-sleep", {
    valid: [
        `it("advances a fake clock", async () => {
            vi.useFakeTimers();
            const pending = run();
            vi.advanceTimersByTime(50);
            await pending;
        });`,
        `describe("with fake timers", () => {
            beforeEach(() => {
                vi.useFakeTimers();
            });
            it("sleeps on the fake clock", async () => {
                await new Promise((resolve) => setTimeout(resolve, 50));
            });
        });`,
        `it("delays inside a fake server, not in the test", async () => {
            const server = fake(async () => {
                await new Promise((resolve) => setTimeout(resolve, 50));
                return "ok";
            });
            await server.call();
        });`,
        `it("aborts on a timer it does not await", async () => {
            setTimeout(() => controller.abort(), 50);
            await run(controller.signal);
        });`,
        `it("awaits the event", async () => {
            start();
            await once(emitter, "done");
        });`,
        `it("yields one turn", async () => {
            await new Promise((resolve) => setImmediate(resolve));
        });`,
        `async function retry() {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }`,
        `const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        export async function backoff() {
            await sleep(10);
        }`,
    ],
    invalid: [
        {
            code: `it("does nothing while idle", async () => {
                start();
                await new Promise((r) => setTimeout(r, 50));
                expect(spy).not.toHaveBeenCalled();
            });`,
            errors: [{ messageId: "sleep" }],
        },
        {
            code: `import { setTimeout as sleep } from "node:timers/promises";
            it("waits", async () => {
                await sleep(50);
            });`,
            errors: [{ messageId: "sleep" }],
        },
        {
            code: `import { scheduler } from "node:timers/promises";
            it("waits", async () => {
                await scheduler.wait(20);
            });`,
            errors: [{ messageId: "sleep" }],
        },
        {
            code: `const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
            beforeEach(async () => {
                await sleep(10);
            });`,
            errors: [{ messageId: "sleep" }],
        },
        {
            code: `function pause(ms) {
                return new Promise((resolve) => {
                    setTimeout(() => resolve(), ms);
                });
            }
            it("waits", async () => {
                await pause(5);
            });`,
            errors: [{ messageId: "sleep" }],
        },
        {
            code: `it("waits in a then", async () => {
                await run().then(async () => {
                    await new Promise((r) => setTimeout(r, 5));
                });
            });`,
            errors: [{ messageId: "sleep" }],
        },
        {
            code: `it("fakes only the interval", async () => {
                vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
                await new Promise((r) => setTimeout(r, 50));
            });`,
            errors: [{ messageId: "sleep" }],
        },
        {
            code: `it("waits for a page", async () => {
                await page.waitForTimeout(500);
                await page.goto(url, { waitUntil: "networkidle" });
            });`,
            errors: [{ messageId: "timedWait" }, { messageId: "timedWait" }],
        },
    ],
});

run("no-spy-polling", {
    valid: [
        `it("waits on the awaited result", async () => {
            const result = await run();
            await vi.waitFor(() => expect(result.status).toBe("done"));
        });`,
        `it("waits for the answer", async () => {
            const res = await vi.waitFor(async () => {
                const answer = await fetch(url);
                expect(answer.ok).toBe(true);
                return answer;
            });
            expect(await res.text()).toBe("ok");
        });`,
        `it("awaits the call", async () => {
            const called = Promise.withResolvers();
            const spy = vi.fn(() => called.resolve());
            run(spy);
            await called.promise;
            expect(spy).toHaveBeenCalledTimes(1);
        });`,
        {
            code: `export async function retry() {
                const deadline = Date.now() + 1000;
                while (Date.now() < deadline) {
                    await attempt();
                }
            }`,
            filename: "src/retry.ts",
        },
        `it("loops over rows", async () => {
            for (let i = 0; i < 3; i++) {
                await step(i);
            }
        });`,
    ],
    invalid: [
        {
            code: `it("calls the hook", async () => {
                run();
                await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
            });`,
            errors: [{ messageId: "poll" }],
        },
        {
            code: `it("calls fetch twice", async () => {
                run();
                await vi.waitFor(() => {
                    expect(fetchMock.mock.calls).toHaveLength(2);
                });
            });`,
            errors: [{ messageId: "poll" }],
        },
        {
            code: `it("records one call", async () => {
                run();
                await expect.poll(() => calls.length).toBe(1);
                await expect.poll(() => requests).toHaveLength(1);
            });`,
            errors: [{ messageId: "poll" }, { messageId: "poll" }],
        },
        {
            code: `it("records a request", async () => {
                run();
                await vi.waitUntil(() => server.requests.length > 0);
            });`,
            errors: [{ messageId: "poll" }],
        },
        {
            code: `async function waitUntilReady() {
                const deadline = Date.now() + 1000;
                while (Date.now() < deadline) {
                    if (ready) return;
                    await tick();
                }
            }`,
            errors: [{ messageId: "clock" }],
        },
    ],
});

run("no-conditional-assert", {
    valid: [
        `it("checks both fields", () => {
            const r = check();
            expect(r.ok).toBe(true);
            expect(r.value).toBe(1);
        });`,
        `it("narrows with a throw", () => {
            const r = check();
            if (!r.ok) throw new Error("not ok");
            expect(r.value).toBe(1);
        });`,
        `it("expects the rejection", async () => {
            await expect(check()).rejects.toThrow("boom");
        });`,
        `function expectRow(row) {
            if (row) expect(row.id).toBe(1);
        }`,
    ],
    invalid: [
        {
            code: `it("checks the value", () => {
                const r = check();
                if (r.ok) {
                    expect(r.value).toBe(1);
                }
            });`,
            errors: [{ messageId: "conditional" }],
        },
        {
            code: `it("throws", async () => {
                try {
                    await check();
                } catch (e) {
                    expect(e).toBeInstanceOf(Error);
                }
            });`,
            errors: [{ messageId: "conditional" }],
        },
        {
            code: `it("checks when ready", () => {
                ready && expect(value).toBe(1);
            });`,
            errors: [{ messageId: "conditional" }],
        },
        {
            code: `it("picks by mode", () => {
                mode === "a" ? expect(value).toBe(1) : expect(value).toBe(2);
            });`,
            errors: [{ messageId: "conditional" }, { messageId: "conditional" }],
        },
        {
            code: `it("switches on kind", () => {
                switch (kind) {
                    case "a":
                        expect(value).toBe(1);
                        break;
                }
            });`,
            errors: [{ messageId: "conditional" }],
        },
        {
            code: `it("checks the posted body in the fake", async () => {
                const server = fake((req) => {
                    if (req.method === "POST") expect(req.body).toBe("x");
                });
                await server.run();
            });`,
            errors: [{ messageId: "conditional" }],
        },
    ],
});

run("no-branching-expected", {
    valid: [
        `it.each([{ input: 1, want: 2 }])("doubles", ({ input, want }) => {
            expect(double(input)).toBe(want);
        });`,
        `it("picks by a local flag", () => {
            const big = count > 1;
            expect(label()).toBe(big ? "many" : "one");
        });`,
        `it.each([{ on: true }])("reads a flag", ({ on }) => {
            const value = on ? 1 : 2;
            expect(value).toBe(1);
        });`,
    ],
    invalid: [
        {
            code: `it.each([{ input: 1 }, { input: 2 }])("doubles", ({ input }) => {
                expect(double(input)).toBe(input === 1 ? 2 : 4);
            });`,
            errors: [{ messageId: "branch" }],
        },
        {
            code: `test.each([["a"], ["b"]])("runs %s", (name) => {
                expect(check(name)).toEqual(name === "a" ? pass : fail);
            });`,
            errors: [{ messageId: "branch" }],
        },
        {
            code: `describe.each([{ n: 1 }, { n: 2 }])("counts", (row) => {
                it("labels", () => {
                    expect(label(row.n)).toBe(row.n > 1 ? "many" : "one");
                });
            });`,
            errors: [{ messageId: "branch" }],
        },
    ],
});

run("no-empty-catch", {
    valid: [
        { code: `send().catch((err) => log.warn("send failed", err));`, filename: "src/send.ts" },
        `send().catch((err) => {
            console.error(err);
        });`,
        { code: `const ok = await res.json().catch(() => null);`, filename: "src/send.ts" },
        `function close() {
            return send().catch(() => {});
        }`,
        `promise.catch(handle);`,
        `send().then(() => {}, onError);`,
    ],
    invalid: [
        {
            code: `void send().catch(() => {});`,
            filename: "src/send.ts",
            errors: [{ messageId: "empty" }],
        },
        { code: `send().catch(() => undefined);`, errors: [{ messageId: "empty" }] },
        { code: `send().catch(() => null);`, errors: [{ messageId: "empty" }] },
        { code: `client.close().then(done, () => {});`, errors: [{ messageId: "empty" }] },
        { code: `res.body?.cancel().catch(() => {});`, errors: [{ messageId: "empty" }] },
        { code: `load().catch(function () {}).finally(stop);`, errors: [{ messageId: "empty" }] },
    ],
});
