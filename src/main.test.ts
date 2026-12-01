import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { create as createMessage } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import {
    type Address,
    getAddressEncoder,
    getBase58Decoder,
    getBase64Encoder,
    getCompiledTransactionMessageDecoder,
    getTransactionDecoder,
    type KeyPairSigner,
    createDefaultRpcTransport,
    type RpcTransport,
} from "@solana/kit";
import { getTransferCheckedInstructionDataDecoder } from "@solana-program/token";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type pg from "pg";
import { stringify } from "smol-toml";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BootCheckError } from "./boot.ts";
import { parseSettings, SECRET_VARS, type Secrets, secretsEnv, type Settings } from "./config.ts";
import { jsonLog, memoryLog, silentLog } from "./log.ts";
import {
    ReserveAndSignRequestSchema,
    X402SignerService,
} from "./gen/bugnet/payments/v1/x402_pb.ts";
import { indexHolder, installReload, main, routeConsole, startService } from "./main.ts";
import { depositKeysFrom } from "./deposits/keys.ts";
import { ensureDeposit, findDeposit } from "./deposits/store.ts";
import { findOrder } from "./orders/store.ts";
import { orderPublicKeyBase64 } from "./orders/token.ts";
import { usdcAta } from "./solana/accounts.ts";
import type { SolanaRpc } from "./solana/rpc.ts";
import { TOKEN_PROGRAM, USDC_MINT } from "./solana/constants.ts";
import { create, until } from "./testing/app.ts";
import { testDb, type TestDb } from "./testing/db.ts";
import { createFakeRpc, epochAt, type FakeRpcScript } from "./testing/fake-rpc.ts";
import { testSigner } from "./testing/keys.ts";
import { MAINNET_GENESIS, type RouterTransport } from "./solana/router/index.ts";
import { fakeEndpoint, netFail, rpcOk, stall } from "./solana/router/testing.ts";
import { startFakeChain, type FakeChain } from "./testing/fake-chain.ts";
import { startFakeRouter, type FakeRouter } from "./testing/fake-router.ts";
import { seedOrder, seedPayment } from "./testing/orders.ts";
import { makeTestPki } from "./testing/pki.ts";
import { seedAccount, seedFunding, seedX402Payment, TEST_PAYTO } from "./testing/x402.ts";
import { newOrderId } from "./orders/ids.ts";
import { enqueueAllowanceEvent } from "./x402/outbox.ts";
import { resetMirrorState } from "./x402/mirror.ts";
import { parseIndex } from "./x402/index-file.ts";
import { readTail } from "./x402/tail.ts";

const slowListener = vi.hoisted(() => ({ ms: 0, starts: [] as Promise<unknown>[] }));
const pacedJobs = vi.hoisted(() => [] as string[]);
// Lets a test await the next run of an every job, or the stop of its schedule
const jobHooks = vi.hoisted(() => {
    const runs = new Map<string, ((run: Promise<unknown>) => void)[]>();
    const stops = new Map<string, (() => void)[]>();
    const add = <T>(waiting: Map<string, T[]>, name: string, waiter: T) =>
        waiting.set(name, [...(waiting.get(name) ?? []), waiter]);
    const take = <T>(waiting: Map<string, T[]>, name: string): T[] => {
        const list = waiting.get(name) ?? [];
        waiting.delete(name);
        return list;
    };
    return {
        ran(name: string, run: Promise<unknown>): Promise<unknown> {
            for (const waiter of take(runs, name)) waiter(run);
            return run;
        },
        stopped(name: string): void {
            for (const waiter of take(stops, name)) waiter();
        },
        // The run as a field, so awaiting the start does not wait for the run
        started: (name: string) =>
            new Promise<{ run: Promise<unknown> }>((resolve) =>
                add(runs, name, (run: Promise<unknown>) => resolve({ run })),
            ),
        nextStop: (name: string) => new Promise<void>((resolve) => add(stops, name, resolve)),
    };
});
vi.mock("./jobs/every.ts", async (importOriginal) => {
    const real = await importOriginal<typeof import("./jobs/every.ts")>();
    return {
        ...real,
        every: (...[ms, name, fn, log]: Parameters<typeof real.every>) => {
            const stop = real.every(ms, name, () => jobHooks.ran(name, fn()), log);
            return () => {
                stop();
                jobHooks.stopped(name);
            };
        },
        paced: (
            name: string,
            ...rest: Parameters<typeof real.paced> extends [string, ...infer R] ? R : never
        ) => {
            pacedJobs.push(name);
            return real.paced(name, ...rest);
        },
    };
});
vi.mock("./x402/listener.ts", async (importOriginal) => {
    const real = await importOriginal<typeof import("./x402/listener.ts")>();
    return {
        ...real,
        startSignerListener: (...args: Parameters<typeof real.startSignerListener>) => {
            const started = (async () => {
                await new Promise((r) => setTimeout(r, slowListener.ms));
                return real.startSignerListener(...args);
            })();
            slowListener.starts.push(started);
            return started;
        },
    };
});

// The rpc each job was handed: the lane test pins the alarms job's to the background lane, and
// a daily audit moved to the money lane must show as a different object
const jobRpcs = vi.hoisted(() => new Map<string, unknown>());
vi.mock("./jobs/alarms.ts", async (importOriginal) => {
    const real = await importOriginal<typeof import("./jobs/alarms.ts")>();
    return {
        ...real,
        checkAlarms: (...args: Parameters<typeof real.checkAlarms>) => {
            jobRpcs.set("alarms", args[0].rpc);
            return real.checkAlarms(...args);
        },
    };
});
vi.mock("./jobs/reconciler.ts", async (importOriginal) => {
    const real = await importOriginal<typeof import("./jobs/reconciler.ts")>();
    return {
        ...real,
        reconcileSettling: (...args: Parameters<typeof real.reconcileSettling>) => {
            jobRpcs.set("reconcile", args[0].rpc);
            return real.reconcileSettling(...args);
        },
    };
});
vi.mock("./jobs/audit.ts", async (importOriginal) => {
    const real = await importOriginal<typeof import("./jobs/audit.ts")>();
    return {
        ...real,
        auditInflows: (...args: Parameters<typeof real.auditInflows>) => {
            jobRpcs.set("auditInflows", args[0].rpc);
            return real.auditInflows(...args);
        },
    };
});
vi.mock("./x402/audit.ts", async (importOriginal) => {
    const real = await importOriginal<typeof import("./x402/audit.ts")>();
    return {
        ...real,
        auditX402: (...args: Parameters<typeof real.auditX402>) => {
            jobRpcs.set("auditX402", args[0].rpc);
            return real.auditX402(...args);
        },
    };
});

type Tables = Record<string, Record<string, unknown>>;

const MIN = 60_000;
const API_KEY = "main-test-api-key";
const EVENT_KEY = orderPublicKeyBase64(Buffer.alloc(32, 9));

let db: TestDb;
let configDir: string;
let refundWallet: KeyPairSigner;
let recipient: KeyPairSigner;
let owners: Map<string, Address>;
let settings: Settings;
let secrets: Secrets;

async function secretKey(seed: number): Promise<string> {
    const signer = await testSigner(seed);
    const bytes = new Uint8Array(64);
    bytes.fill(seed, 0, 32);
    bytes.set(getAddressEncoder().encode(signer.address), 32);
    return getBase58Decoder().decode(bytes);
}

function tables(over: Tables = {}): Tables {
    const base: Tables = {
        http: { internal_listen: "127.0.0.1:0", public_listen: "127.0.0.1:0" },
        database: { url: db.url },
        solana: { recipient: recipient.address },
        router: { event_public_key: EVENT_KEY },
    };
    for (const [table, fields] of Object.entries(over)) base[table] = { ...base[table], ...fields };
    return base;
}

function testSettings(over: Tables = {}): Settings {
    return parseSettings(stringify(tables(over)), "main.test");
}

function writeConfig(over: Tables = {}): string {
    const file = path.join(configDir, `payments-${randomBytes(4).toString("hex")}.toml`);
    writeFileSync(file, stringify(tables(over)));
    return file;
}

function tokenAccount(owner: Address) {
    return {
        owner: TOKEN_PROGRAM,
        data: {
            program: "spl-token",
            parsed: {
                type: "account",
                info: {
                    mint: USDC_MINT,
                    owner,
                    state: "initialized",
                    tokenAmount: { amount: "50000000", decimals: 6 },
                },
            },
        },
    };
}

function accountAt(ata: string) {
    const owner = owners.get(ata);
    return owner === undefined ? null : tokenAccount(owner);
}

function okRpc(script: Partial<FakeRpcScript> = {}) {
    return createFakeRpc({
        getAccountInfo: (ata: string) => ({ value: accountAt(ata) }),
        ...script,
    });
}

async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
}

function health(port: number): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/healthz`);
}

async function answersHealth(port: number): Promise<boolean> {
    return (await health(port).catch(() => null))?.status === 200;
}

// Runs that start after this call, one after another, as an every job never overlaps its runs
async function afterRuns(name: string, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
        const { run } = await jobHooks.started(name);
        await run.catch(() => undefined);
    }
}

function postEvent(port: number): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/v1/events`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bugnet-event-id": "evt_1" },
        body: JSON.stringify({ id: "evt_1", type: "placement.failed", payload: {} }),
    });
}

function signature(): string {
    return getBase58Decoder().decode(randomBytes(64));
}

async function seedSettling(): Promise<string> {
    const now = Date.now();
    const { order } = await seedOrder(db.pool, {
        state: "settling",
        createdAt: new Date(now - 2 * MIN),
        expiresAt: new Date(now + 13 * MIN),
    });
    await seedPayment(db.pool, order.id, {
        txSignature: signature(),
        createdAt: new Date(now - MIN),
        lastValidBlockHeight: 2_000n,
    });
    return order.id;
}

async function stateOf(orderId: string): Promise<string | undefined> {
    return (await findOrder(db.pool, orderId))?.state;
}

// main builds its own RPC from the first RPC URL, so its tests answer JSON-RPC over HTTP
async function rpcStub(withAccounts: boolean): Promise<{ url: string; close(): Promise<void> }> {
    const server = createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => (body += chunk));
        req.on("end", () => {
            const call = JSON.parse(body) as { id: unknown; method: string; params: unknown[] };
            const context = { slot: 1 };
            const answer =
                call.method === "getGenesisHash"
                    ? { result: MAINNET_GENESIS }
                    : call.method === "getBalance"
                      ? { result: { context, value: 1_000_000_000 } }
                      : call.method === "getAccountInfo"
                        ? {
                              result: {
                                  context,
                                  value: withAccounts ? accountAt(String(call.params[0])) : null,
                              },
                          }
                        : { error: { code: -32601, message: `unexpected ${call.method}` } };
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, ...answer }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}/?api-key=${API_KEY}`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

const PEM_MAIN_TEST =
    "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIMainTest\n-----END PRIVATE KEY-----\n";

function envFor(rpcUrl: string, over: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        BUGNET_PAYMENTS_TOKEN: secrets.paymentsToken,
        BUGNET_ORDER_PRIVATE_KEY: secrets.orderSeed.toString("base64"),
        BUGNET_CLAIM_KEY: secrets.claimKey.toString("base64"),
        BUGNET_DEPOSIT_SEED: Buffer.alloc(32, 9).toString("base64"),
        BUGNET_FEE_PAYER_KEY: secrets.feePayerKey,
        BUGNET_REFUND_KEY: secrets.refundKey,
        BUGNET_SOLANA_RPC_URL: rpcUrl,
    };
    for (const [name, value] of Object.entries(over)) {
        if (value === undefined) delete env[name];
        else env[name] = value;
    }
    return env;
}

// Signals main once both listeners answer, or when the wait fails, so it never outlives the test
async function runMain(
    env: NodeJS.ProcessEnv,
    signal: NodeJS.Signals,
    whileUp: () => void = () => {},
): Promise<{ code: number; ports: number[] }> {
    const ports = [await freePort(), await freePort()];
    const config = writeConfig({
        http: {
            internal_listen: `127.0.0.1:${ports[0]}`,
            public_listen: `127.0.0.1:${ports[1]}`,
        },
    });
    const exit = main(["-config", config], env);
    try {
        await until(
            async () => (await answersHealth(ports[0]!)) && (await answersHealth(ports[1]!)),
            10_000,
        );
        whileUp();
    } finally {
        process.emit(signal);
    }
    return { code: await exit, ports };
}

function captureStderr(): string[] {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
    }) as typeof process.stderr.write);
    return lines;
}

function parsed(lines: string[]): Record<string, unknown>[] {
    return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeAll(async () => {
    db = await testDb();
    configDir = mkdtempSync(path.join(tmpdir(), "bn-pay-main-"));
    refundWallet = await testSigner(6);
    recipient = await testSigner(1);
    owners = new Map([
        [await usdcAta(recipient.address), recipient.address],
        [await usdcAta(refundWallet.address), refundWallet.address],
    ]);
    settings = testSettings();
    secrets = {
        paymentsToken: "gateway-to-payments-main-test-0123456789",
        routerToken: "",
        orderSeed: Buffer.alloc(32, 1),
        claimKey: Buffer.alloc(32, 2),
        feePayerKey: await secretKey(5),
        refundKey: await secretKey(6),
        rpcUrls: [],
        rpcUrlsFrom: "BUGNET_SOLANA_RPC_URL",
        rpcSingleIgnored: false,
        allowanceKey: "",
        x402TlsKey: "",
        depositSeed: Buffer.alloc(32, 9),
        depositSeedPrevious: null,
    };
});
afterAll(async () => {
    rmSync(configDir, { recursive: true, force: true });
    await db.close();
});
beforeEach(async () => {
    await db.pool.query("truncate orders cascade");
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

describe("startService", () => {
    it("boots and answers health on both listeners", async () => {
        const s = await startService({ settings, secrets, rpc: okRpc(), log: silentLog });
        try {
            expect((await fetch(`http://127.0.0.1:${s.internalPort}/healthz`)).status).toBe(200);
            expect((await fetch(`http://127.0.0.1:${s.publicPort}/healthz`)).status).toBe(200);
        } finally {
            await s.stop();
        }
    });

    it("opens no listener when a boot check fails", async () => {
        const internal = await freePort();
        const pub = await freePort();
        const failing = testSettings({
            http: { internal_listen: `127.0.0.1:${internal}`, public_listen: `127.0.0.1:${pub}` },
        });
        const openDuringCheck: boolean[] = [];
        const rpc = createFakeRpc({
            getAccountInfo: async () => {
                openDuringCheck.push((await answersHealth(internal)) || (await answersHealth(pub)));
                return { value: null };
            },
        });
        const started = startService({ settings: failing, secrets, rpc });
        try {
            await expect(started).rejects.toBeInstanceOf(BootCheckError);
        } finally {
            await started.then(
                (s) => s.stop(),
                () => {},
            );
        }
        expect(openDuringCheck).toEqual([false]);
        await expect(fetch(`http://${failing.http.internal_listen}/healthz`)).rejects.toThrow();
        await expect(fetch(`http://${failing.http.public_listen}/healthz`)).rejects.toThrow();
    });

    it("refuses to start with allowance_wallet empty while an allowance order is unfinished", async () => {
        await seedOrder(db.pool, {
            kind: "start",
            state: "paid",
            payInto: "allowance",
            amountMicros: 1_013_000,
            allowanceMicros: 1_000_000,
            feeMicros: 3_000,
        });
        const internal = await freePort();
        const pub = await freePort();
        const failing = testSettings({
            http: { internal_listen: `127.0.0.1:${internal}`, public_listen: `127.0.0.1:${pub}` },
        });
        await expect(
            startService({ settings: failing, secrets, rpc: okRpc(), log: silentLog }),
        ).rejects.toThrow(/allowance_wallet is empty while 1 allowance order/);
        await expect(fetch(`http://${failing.http.internal_listen}/healthz`)).rejects.toThrow();
    });

    it("refuses to start while an open deposit's seed version is not loaded", async () => {
        const { order } = await seedOrder(db.pool, { amountMicros: 50_000 });
        await db.pool.query(
            `insert into deposits (order_id, address, token_account, key_version, salt, created_at)
             values ($1, 'deposit-address', 'deposit-token-account', 2, $2, now())`,
            [order.id, Buffer.alloc(16, 1)],
        );
        const internal = await freePort();
        const pub = await freePort();
        const failing = testSettings({
            http: { internal_listen: `127.0.0.1:${internal}`, public_listen: `127.0.0.1:${pub}` },
        });
        await expect(
            startService({ settings: failing, secrets, rpc: okRpc(), log: silentLog }),
        ).rejects.toThrow(/BUGNET_DEPOSIT_SEED for version 2 is missing while 1 deposits use it/);
        await expect(fetch(`http://${failing.http.internal_listen}/healthz`)).rejects.toThrow();
    });

    it("warns at boot when an order can be larger than the refund daily cap", async () => {
        const capWarnings = (log: ReturnType<typeof memoryLog>) =>
            log.lines.filter(
                (l) => typeof l.msg === "string" && l.msg.startsWith("orders.max_amount_micros"),
            );
        for (const [cap, warned] of [
            [100_000_000, false],
            [99_999_999, true],
        ] as const) {
            const log = memoryLog();
            const s = await startService({
                settings: testSettings({
                    orders: { max_amount_micros: 100_000_000 },
                    refunds: { daily_cap_micros: cap },
                }),
                secrets,
                rpc: okRpc(),
                log,
            });
            try {
                expect(log.lines.some((l) => l.msg === "payments started")).toBe(true);
            } finally {
                await s.stop();
            }
            expect(capWarnings(log)).toEqual(
                warned
                    ? [
                          expect.objectContaining({
                              level: "warn",
                              msg:
                                  "orders.max_amount_micros is above refunds.daily_cap_micros, " +
                                  "a refund above the cap always goes to the manual queue",
                              maxAmountMicros: 100_000_000,
                              dailyCapMicros: 99_999_999,
                              manualReason: "refund_exceeds_cap",
                          }),
                      ]
                    : [],
            );
        }
    });

    it("takes orders on the internal listener and challenges them on the public one", async () => {
        const s = await startService({ settings, secrets, rpc: okRpc(), log: silentLog });
        try {
            const created = await fetch(`http://127.0.0.1:${s.internalPort}/v1/orders`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${secrets.paymentsToken}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify(create()),
            });
            expect(created.status).toBe(200);
            const { orderId } = (await created.json()) as { orderId: string };
            const res = await fetch(`http://127.0.0.1:${s.publicPort}/o/${orderId}`, {
                headers: { accept: "application/json" },
            });
            expect(res.status).toBe(402);
            const pr = decodePaymentRequiredHeader(res.headers.get("payment-required")!);
            expect(pr.resource.url).toBe(`${settings.http.public_url}/o/${orderId}`);
            expect(pr.accepts[0]).toMatchObject({
                payTo: recipient.address,
                extra: { feePayer: (await testSigner(5)).address, memo: orderId },
            });
        } finally {
            await s.stop();
        }
    });

    it("checks router event signatures with the configured key", async () => {
        const s = await startService({ settings, secrets, rpc: okRpc(), log: silentLog });
        try {
            const res = await postEvent(s.internalPort);
            expect(res.status).toBe(401);
            expect(await res.json()).toEqual({ error: "bad_signature" });
        } finally {
            await s.stop();
        }
    });

    it("without refunds needs no event key, refuses events 503 and sends no refunds", async () => {
        const now = Date.now();
        const { order } = await seedOrder(db.pool, { state: "refunding" });
        await db.pool.query(
            `insert into refunds (order_id, kind, reason, amount_micros, destination, payer, state,
                tx_signature, wire_tx, last_valid_block_height, signed_at, sent_at)
             values ($1, 'full', 'unredeemed', 10000, 'dest', 'payer', 'sent', $2, 'AAAA', 2000,
                $3, $3)`,
            [order.id, signature(), new Date(now - MIN)],
        );
        const rpc = okRpc();
        const s = await startService({
            settings: testSettings({
                router: { event_public_key: "" },
                refunds: { enabled: false },
                jobs: { refunds_every: "20ms", sweep_every: "20ms" },
            }),
            secrets,
            rpc,
            log: silentLog,
        });
        try {
            const res = await postEvent(s.internalPort);
            expect(res.status).toBe(503);
            expect(await res.json()).toEqual({ error: "events_disabled" });
            // A refunds job on the same schedule would have ticked by the third sweep
            await afterRuns("sweep", 3);
        } finally {
            await s.stop();
        }
        expect(await stateOf(order.id)).toBe("refunding");
        expect(rpc.calls.getSignatureStatuses).toBe(0);
    });

    it("reconciles settling orders once at start", async () => {
        const orderId = await seedSettling();
        const s = await startService({
            settings: testSettings({ jobs: { reconcile_every: "1h" } }),
            secrets,
            rpc: okRpc(),
            log: silentLog,
        });
        try {
            await until(async () => (await stateOf(orderId)) === "paid", 5_000);
        } finally {
            await s.stop();
        }
    });

    it("lets a running job finish before it closes the pool", async () => {
        const orderId = await seedSettling();
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const rpc = okRpc({ getEpochInfo: () => held.then(() => epochAt(1_000n)) });
        const s = await startService({
            settings: testSettings({ jobs: { reconcile_every: "1h" } }),
            secrets,
            rpc,
            log: silentLog,
        });
        let stopped = false;
        try {
            await until(async () => rpc.calls.getEpochInfo === 1, 5_000);
            const schedulesStopped = jobHooks.nextStop("sweep");
            void s.stop().then(() => {
                stopped = true;
            });
            await schedulesStopped;
            // A stop that went on past the running job would have closed both ports by now
            expect((await health(s.internalPort)).status).toBe(200);
            expect((await health(s.publicPort)).status).toBe(200);
            expect(stopped).toBe(false);
        } finally {
            release();
            await s.stop();
        }
        expect(await stateOf(orderId)).toBe("paid");
        await expect(health(s.internalPort)).rejects.toThrow();
        await expect(health(s.publicPort)).rejects.toThrow();
    });

    it("starts no job run once stop has begun", async () => {
        await seedSettling();
        let release = () => {};
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const rpc = okRpc({
            getEpochInfo: () => held.then(() => epochAt(1_000n)),
            getSignatureStatuses: () => ({ value: [null] }),
        });
        // The first tick, which waits behind the held run at start
        const tick = jobHooks.started("reconcile");
        const s = await startService({
            settings: testSettings({ jobs: { reconcile_every: "20ms" } }),
            secrets,
            rpc,
            log: silentLog,
        });
        let queued: Promise<unknown> | undefined;
        try {
            await until(async () => rpc.calls.getEpochInfo === 1, 5_000);
            ({ run: queued } = await tick);
            void s.stop();
        } finally {
            release();
            await s.stop();
        }
        await queued;
        expect(rpc.calls.getEpochInfo).toBe(1);
    });

    it("runs the sweeper, the refund executor and the alarms on their schedules", async () => {
        const now = Date.now();
        const expiring = await seedOrder(db.pool, {
            createdAt: new Date(now - 20 * MIN),
            expiresAt: new Date(now - 5 * MIN),
        });
        const refunding = await seedOrder(db.pool, { state: "refunding" });
        await db.pool.query(
            `insert into refunds (order_id, kind, reason, amount_micros, destination, payer, state,
                tx_signature, wire_tx, last_valid_block_height, signed_at, sent_at)
             values ($1, 'full', 'unredeemed', 10000, 'dest', 'payer', 'sent', $2, 'AAAA', 2000,
                $3, $3)`,
            [refunding.order.id, signature(), new Date(now - MIN)],
        );
        const log = memoryLog();
        const s = await startService({
            settings: testSettings({
                alarms: { fee_payer_min_lamports: 2_000_000_000 },
                jobs: { sweep_every: "20ms", refunds_every: "20ms", alarms_every: "20ms" },
            }),
            secrets,
            rpc: okRpc(),
            log,
        });
        try {
            await until(async () => (await stateOf(expiring.order.id)) === "expired", 5_000);
            await until(async () => (await stateOf(refunding.order.id)) === "refunded", 5_000);
            await until(async () => log.lines.some((l) => l.alarm === "fee_payer_sol_low"), 5_000);
        } finally {
            await s.stop();
        }
    });

    it("startService wires the deposit job whenever a seed is loaded", async () => {
        const cases = [
            { enabled: true, seed: Buffer.alloc(32, 9), wired: true },
            { enabled: false, seed: Buffer.alloc(32, 9), wired: true },
            { enabled: false, seed: null, wired: false },
        ];
        for (const c of cases) {
            pacedJobs.length = 0;
            const s = await startService({
                settings: testSettings({ deposits: { enabled: c.enabled } }),
                secrets: { ...secrets, depositSeed: c.seed },
                rpc: okRpc(),
                log: silentLog,
            });
            try {
                expect(pacedJobs.includes("deposits")).toBe(c.wired);
            } finally {
                await s.stop();
            }
        }
    });

    it("the deposit job marks a deposit past its grace with allowance_wallet empty", async () => {
        const now = Date.now();
        const { order } = await seedOrder(db.pool, {
            createdAt: new Date(now - 20 * MIN),
            expiresAt: new Date(now - 5 * MIN),
        });
        const keys = depositKeysFrom(secrets, 1)!;
        await ensureDeposit(db.pool, keys, order, new Date(now - 20 * MIN));
        const s = await startService({
            settings: testSettings({ deposits: { enabled: false, busy_every: "50ms" } }),
            secrets,
            rpc: okRpc(),
            log: silentLog,
        });
        try {
            await until(
                async () => (await findDeposit(db.pool, order.id))?.expiryDueAt != null,
                5_000,
            );
        } finally {
            await s.stop();
        }
    });

    it("redacts every loaded secret and every set test secret in its default log", async () => {
        await seedSettling();
        const all: Secrets = {
            ...secrets,
            routerToken: "router-token-start-test",
            rpcUrls: ["https://rpc.example/?api-key=start-test"],
            allowanceKey: "allowance-key-start-test",
            x402TlsKey: PEM_MAIN_TEST,
            depositSeedPrevious: Buffer.alloc(32, 14),
        };
        vi.stubEnv("BUGNET_TEST_PAYER_MNEMONIC", "abandon ability able, about above absent");
        const values = [
            ...Object.values(secretsEnv(all)),
            process.env.BUGNET_TEST_PAYER_MNEMONIC!,
        ] as string[];
        const down = () => {
            throw new Error(`rpc down: ${values.join(" | ")}`);
        };
        const lines = captureStderr();
        const s = await startService({
            settings: testSettings({ jobs: { reconcile_every: "1h" } }),
            secrets: all,
            rpc: okRpc({ getEpochInfo: down, getSignatureStatuses: down }),
        });
        try {
            await until(async () => lines.some((l) => l.includes('"err"')), 5_000);
        } finally {
            await s.stop();
        }
        const failed = parsed(lines).filter((l) => l.err !== undefined);
        expect(failed).toHaveLength(1);
        expect(failed[0]!.err).toEqual({
            name: "Error",
            message: `rpc down: ${values.map(() => "[redacted]").join(" | ")}`,
        });
        for (const value of values) expect(lines.join("")).not.toContain(value);
    });
});

describe("deposits over HTTP", () => {
    let chain: FakeChain;
    beforeAll(async () => {
        chain = await startFakeChain({ autoFinalize: true });
        for (const w of [recipient, refundWallet]) {
            chain.setTokenAccount({
                address: await usdcAta(w.address),
                owner: w.address,
                amount: 0n,
            });
        }
    });
    afterAll(async () => {
        await chain.close();
    });

    it("HTTP end to end on FakeChain", async () => {
        chain.fundLamports((await testSigner(5)).address, 1_000_000_000n);
        const payer = await testSigner(41);
        const source = await usdcAta(payer.address);
        chain.setTokenAccount({ address: source, owner: payer.address, amount: 1_000_000n });
        const now = Date.now();
        const { order } = await seedOrder(db.pool, {
            amountMicros: 50_000,
            createdAt: new Date(now),
            expiresAt: new Date(now + 15 * MIN),
        });
        const s = await startService({
            settings: testSettings({
                deposits: { busy_every: "50ms", idle_every: "50ms", rpc_calls_per_second: 5 },
            }),
            secrets,
            rpc: chain.rpc,
            log: silentLog,
        });
        try {
            const url = `http://127.0.0.1:${s.publicPort}/o/${order.id}`;
            const page = await fetch(url, { headers: { accept: "text/html" } });
            expect(page.status).toBe(200);
            const dep = (await findDeposit(db.pool, order.id))!;
            expect(await page.text()).toContain(dep.address);

            // A page polls every 2 s; this test polls faster, within the status route's limit,
            // and the chain moves on a slot between polls as a real one does
            const seen: string[] = [];
            const status = async () => {
                await new Promise((r) => setTimeout(r, 300));
                chain.advance(1);
                const res = await fetch(`${url}/status`, {
                    headers: { accept: "application/json", "bugnet-client": "checkout" },
                });
                expect(res.status).toBe(200);
                const body = (await res.json()) as {
                    state: string;
                    deposit: { status: string; ready: boolean } | null;
                };
                const at = body.deposit?.status ?? "none";
                if (seen.at(-1) !== at) seen.push(at);
                return body;
            };
            // The poll notes a viewer, which wakes the job to create the account
            await until(async () => (await status()).deposit?.ready === true, 30_000);
            expect((await status()).deposit?.status).toBe("waiting");

            await chain.transfer({
                authority: payer,
                feePayer: payer,
                source,
                destination: dep.tokenAccount,
                micros: 50_000n,
            });
            await until(async () => {
                const d = (await status()).deposit?.status;
                return d === "confirming" || d === "paid";
            }, 30_000);
            await until(async () => (await status()).deposit?.status === "paid", 30_000);
            expect((await status()).state).toBe("paid");
            // Confirming lasts one or two ticks, which a poll may fall between
            expect(seen.filter((x) => x !== "confirming")).toEqual(["waiting", "paid"]);
            expect(chain.balance(await usdcAta(recipient.address))).toBe(50_000n);
        } finally {
            await s.stop();
        }
    }, 120_000);
});

describe("routeConsole", () => {
    it("routes console.error through the redacting logger", () => {
        const out: string[] = [];
        const restore = routeConsole(
            jsonLog("payments", { secrets: ["https://rpc/?api-key=K"], write: (l) => out.push(l) }),
        );
        console.error("Failed to send transaction:", new Error("POST https://rpc/?api-key=K: 429"));
        restore();
        expect(JSON.parse(out[0]!)).toMatchObject({ level: "error" });
        expect(out[0]).not.toContain("api-key=K");
    });

    it("routes console.warn too, keeps one line per call and restores both", () => {
        const { error, warn } = console;
        const log = memoryLog();
        const restore = routeConsole(log);
        console.warn("slow %s", "rpc", { attempt: 2 });
        console.error(new Error("boom"));
        restore();
        expect(log.lines).toMatchObject([
            { level: "warn", msg: "slow rpc { attempt: 2 }" },
            { level: "error", msg: "Error: boom" },
        ]);
        expect(console.error).toBe(error);
        expect(console.warn).toBe(warn);
    });

    it("prints an Error inside an argument as its name and message only", () => {
        const log = memoryLog();
        const restore = routeConsole(log);
        const err = new Error("POST failed", { cause: new Error("https://rpc/?api-key=K") });
        const loop: Record<string, unknown> = { errors: [err] };
        loop.self = loop;
        console.error("send failed", { attempt: 1, nested: loop });
        restore();
        expect(log.lines).toHaveLength(1);
        expect(log.lines[0]!.level).toBe("error");
        expect(String(log.lines[0]!.msg).replace(/\s+/g, " ")).toBe(
            "send failed { attempt: 1, nested: { errors: [ 'Error: POST failed' ], self: '[Circular]' } }",
        );
        expect(JSON.stringify(log.lines)).not.toMatch(/api-key|cause|\bat /);
    });
});

describe("main", () => {
    it("refuses to run without -config", async () => {
        const lines = captureStderr();
        expect(await main([], envFor("http://127.0.0.1:1"))).toBe(2);
        expect(parsed(lines)).toMatchObject([
            { level: "error", msg: "usage: main.js -config FILE" },
        ]);
    });

    it("names a missing secret in one line and returns 1", async () => {
        const lines = captureStderr();
        const env = envFor(`http://127.0.0.1:1/?api-key=${API_KEY}`, {
            BUGNET_CLAIM_KEY: undefined,
        });
        expect(await main(["-config", writeConfig()], env)).toBe(1);
        expect(lines).toHaveLength(1);
        expect(parsed(lines)[0]).toMatchObject({
            level: "error",
            msg: "configuration invalid",
            reason: "BUGNET_CLAIM_KEY must be set",
        });
    });

    it("main names a URL without its scheme by position", async () => {
        const lines = captureStderr();
        const env = envFor("http://127.0.0.1:1", {
            BUGNET_SOLANA_RPC_URLS: "x.example/?api-key=0123456789abcdef0123",
        });
        expect(await main(["-config", writeConfig()], env)).toBe(1);
        expect(lines).toHaveLength(1);
        expect(parsed(lines)[0]).toMatchObject({ level: "error", msg: "configuration invalid" });
        expect(String(parsed(lines)[0]!.reason)).toContain("rpc1 is not a URL");
        expect(lines[0]).not.toContain("0123456789abcdef0123");
        expect(lines[0]).not.toContain("x.example");
    });

    it("logs a failed boot check as one line and returns 1", async () => {
        const rpc = await rpcStub(false);
        const lines = captureStderr();
        try {
            expect(await main(["-config", writeConfig()], envFor(rpc.url))).toBe(1);
        } finally {
            await rpc.close();
        }
        expect(lines).toHaveLength(1);
        expect(parsed(lines)[0]).toMatchObject({ level: "error", msg: "boot check failed" });
        expect(String(parsed(lines)[0]!.reason)).toMatch(
            /recipient USDC account \w+ does not exist/,
        );
        expect(lines[0]).not.toContain(API_KEY);
    });

    it.each(["SIGTERM", "SIGINT"] as const)(
        "runs until %s, then closes its listeners and returns 0",
        async (signal) => {
            const rpc = await rpcStub(true);
            const lines = captureStderr();
            let run: Awaited<ReturnType<typeof runMain>>;
            try {
                run = await runMain(envFor(rpc.url), signal);
            } finally {
                await rpc.close();
            }
            expect(run.code).toBe(0);
            for (const port of run.ports) await expect(health(port)).rejects.toThrow();
            const msgs = parsed(lines).map((l) => l.msg);
            expect(msgs).toContain("payments started");
            expect(msgs).toContain("payments stopped");
            expect(lines.join("")).not.toContain(API_KEY);
        },
    );

    it("redacts every secret variable, as a value and inside an Error in an object", async () => {
        const rpc = await rpcStub(true);
        const env = envFor(rpc.url, {
            BUGNET_PAYMENTS_ROUTER_TOKEN: "router-token-main-test-0123456789abcdef",
            BUGNET_TEST_PAYER_KEY: "test-payer-key-main-test",
            BUGNET_TEST_PAYER_MNEMONIC: "abandon ability able, about above absent",
            BUGNET_RECIPIENT_KEY: "recipient-key-main-test",
            BUGNET_ALLOWANCE_KEY: "allowance-key-main-test",
            BUGNET_X402_TLS_KEY: Buffer.from(PEM_MAIN_TEST).toString("base64"),
            BUGNET_TEST_PG_URL: "postgres://tester:pw-main-test@localhost:5432/postgres",
            // The list wins, so the stub is the list of one and the single URL is only redacted
            BUGNET_SOLANA_RPC_URLS: rpc.url,
            BUGNET_SOLANA_RPC_URL: "https://rpc-b.example/b",
            BUGNET_DEPOSIT_SEED: Buffer.alloc(32, 12).toString("base64"),
            BUGNET_DEPOSIT_SEED_PREVIOUS: Buffer.alloc(32, 13).toString("base64"),
        });
        const values = SECRET_VARS.map((name) => env[name] ?? "");
        expect(values).not.toContain("");
        const lines = captureStderr();
        let run: Awaited<ReturnType<typeof runMain>>;
        try {
            run = await runMain(env, "SIGTERM", () => {
                for (const value of values) {
                    console.error("leaked %s", value, { err: new Error(`call failed: ${value}`) });
                }
            });
        } finally {
            await rpc.close();
        }
        expect(run.code).toBe(0);
        const leaked = parsed(lines).filter((l) => String(l.msg).startsWith("leaked"));
        expect(leaked.map((l) => String(l.msg).replace(/\s+/g, " "))).toEqual(
            values.map(() => "leaked [redacted] { err: 'Error: call failed: [redacted]' }"),
        );
        for (const value of values) expect(lines.join("")).not.toContain(value);
    });
});

describe("deploy unit", () => {
    it("the unit runs the built service with the env file", () => {
        const unit = readFileSync("deploy/bugnet-payments@.service", "utf8");
        for (const line of [
            "User=bugnet-payments",
            "WorkingDirectory=/opt/bugnet/payments/%i",
            "ExecStart=/usr/bin/node /opt/bugnet/payments/%i/dist/main.js -config /etc/bugnet/payments.toml",
            "EnvironmentFile=/etc/bugnet/payments.env",
            "ProtectSystem=strict",
            "NoNewPrivileges=true",
            "Restart=on-failure",
        ]) {
            expect(unit).toContain(line);
        }
    });

    it("has no reload command and no MemoryDenyWriteExecute", () => {
        const unit = readFileSync("deploy/bugnet-payments@.service", "utf8");
        expect(unit).not.toMatch(/^ExecReload=/m);
        expect(unit).not.toMatch(/^MemoryDenyWriteExecute=/m);
    });
});

describe("x402 wiring", () => {
    let dir: string;
    let chain: FakeChain;
    let fakeRouter: FakeRouter;
    let pki: ReturnType<typeof makeTestPki>;
    let allowance: KeyPairSigner;
    let funder: KeyPairSigner;
    let placementState: string | null = null;
    let indexPath: string;
    let x402Secrets: Secrets;
    const EMPTY_INDEX = '{"v":1,"services":[]}';

    function withBalance(rpc: SolanaRpc): SolanaRpc {
        return new Proxy(rpc, {
            get(target, prop, receiver) {
                if (prop === "getBalance") {
                    return () => ({ send: async () => ({ value: 1_000_000_000n }) });
                }
                return Reflect.get(target, prop, receiver) as unknown;
            },
        });
    }

    function x402Settings(over: Tables = {}): Settings {
        const merged: Tables = {
            x402: {
                enabled: true,
                allowance_wallet: allowance.address,
                listen: "127.0.0.1:0",
                tls_cert_file: pki.serverCert,
                client_ca_file: pki.ca,
                indexed_services_file: indexPath,
                release_every: "200ms",
                reserved_release_after: "1s",
                events_every: "200ms",
            },
            router: { url: fakeRouter.url },
        };
        for (const [table, fields] of Object.entries(over)) {
            merged[table] = { ...merged[table], ...fields };
        }
        return testSettings(merged);
    }

    function signerClient(port: number) {
        return createClient(
            X402SignerService,
            createConnectTransport({
                baseUrl: `https://127.0.0.1:${port}`,
                httpVersion: "2",
                nodeOptions: {
                    ca: readFileSync(pki.ca, "utf8"),
                    cert: readFileSync(pki.clientCert, "utf8"),
                    key: readFileSync(pki.clientKey, "utf8"),
                    servername: "bugnet-payments.internal",
                },
            }),
        );
    }

    function reserveRequest(over: { accountId: string }) {
        return createMessage(ReserveAndSignRequestSchema, {
            accountId: over.accountId,
            placementId: "00000000-0000-4000-8000-000000000001",
            ref: "abcdefghijklmnop",
            serviceId: "xs_abcdefghijklmnop",
            method: "POST",
            host: "agent402.tools",
            path: "/v1/auto/chat/completions",
            bodySha256: new Uint8Array(32).fill(2),
            targetSha256: new Uint8Array(32).fill(1),
            paymentRequired: "",
        });
    }

    async function rowState(pool: pg.Pool, table: string, id: string | number) {
        const res = await pool.query<{ state: string }>(
            `select state from ${table} where id = $1`,
            [id],
        );
        return res.rows[0]?.state;
    }

    async function seedAllowanceRefund(pool: pg.Pool, micros: number): Promise<number> {
        const source = await usdcAta(funder.address);
        chain.setTokenAccount({ address: source, owner: funder.address, amount: 0n });
        const account = await seedAccount(pool, {
            state: "open",
            handleSha256: randomBytes(32).toString("hex"),
        });
        const funding = await seedFunding(pool, {
            accountId: account.id,
            allowanceMicros: 1_000_000,
            payer: funder.address,
            sourceTokenAccount: source,
        });
        await pool.query("update x402_pool set committed_micros = 1000000");
        const res = await pool.query<{ id: string }>(
            `insert into refunds (order_id, kind, reason, amount_micros, destination, payer, state,
                from_wallet, budget_waived)
             values ($1, 'allowance', 'x402_unspent', $2, $3, $4, 'pending', 'allowance', false)
             returning id`,
            [funding.orderId, micros, source, funder.address],
        );
        return Number(res.rows[0]!.id);
    }

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), "bn-pay-x402-main-"));
        mkdirSync(path.join(dir, "pki"));
        pki = makeTestPki(path.join(dir, "pki"));
        indexPath = path.join(dir, "x402-index.json");
        writeFileSync(indexPath, EMPTY_INDEX);
        allowance = await testSigner(11);
        funder = await testSigner(12);
        chain = await startFakeChain({ autoFinalize: true });
        for (const [address, owner] of [
            [await usdcAta(allowance.address), allowance.address],
            [await usdcAta(recipient.address), recipient.address],
            [await usdcAta(refundWallet.address), refundWallet.address],
        ] as const) {
            chain.setTokenAccount({
                address,
                owner,
                amount: address === (await usdcAta(allowance.address)) ? 5_000_000n : 0n,
            });
        }
        fakeRouter = await startFakeRouter({
            appendAllowanceEvent: () => ({}),
            appendX402Resolved: () => ({}),
            lookupPlacement: () => {
                if (placementState === null) throw new ConnectError("none", Code.NotFound);
                return {
                    placementId: "00000000-0000-4000-8000-000000000001",
                    state: placementState,
                    x402Capable: true,
                    packageId: "cpu-small",
                };
            },
        });
        x402Secrets = {
            ...secrets,
            allowanceKey: await secretKey(11),
            x402TlsKey: readFileSync(pki.serverKey, "utf8"),
            routerToken: "router-token-0123456789",
        };
    });
    afterAll(async () => {
        await chain.close();
        await fakeRouter.close();
        rmSync(dir, { recursive: true, force: true });
    });
    beforeEach(async () => {
        resetMirrorState();
        await db.pool.query(
            `update x402_tail set token_account = null, opening_balance_micros = 0,
                opening_slot = 0, opened_at = null, verified_slot = 0, verified_at = null,
                finalized_height = 0, mismatch_since = null`,
        );
    });

    it("starts the x402 listener and every job when allowance_wallet is set", async () => {
        const s = await startService({
            settings: x402Settings(),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log: silentLog,
        });
        try {
            expect(s.x402Port).not.toBeNull();
            const res = await signerClient(s.x402Port!).reserveAndSign(
                reserveRequest({ accountId: newOrderId() }),
            );
            expect(res.result.case).toBe("refused");
            expect((await readTail(s.pool)).tokenAccount).toBe(await usdcAta(allowance.address));

            const account = await seedAccount(s.pool, {
                fundedMicros: 1_000_000,
                heldMicros: 10_000,
            });
            const row = await seedX402Payment(s.pool, {
                accountId: account.id,
                state: "reserved",
                createdAt: new Date(Date.now() - 60_000),
            });
            await until(
                async () => (await rowState(s.pool, "x402_payments", row.id)) === "released",
                5_000,
            );

            await enqueueAllowanceEvent(
                s.pool,
                {
                    startOrderId: account.id,
                    orderId: account.id,
                    phase: "paid",
                    amountMicros: 1_000_000,
                    keptMicros: 0,
                    tx: signature(),
                },
                new Date(),
            );
            await until(
                async () =>
                    (
                        await s.pool.query(
                            "select state from x402_router_events where order_id = $1",
                            [account.id],
                        )
                    ).rows[0]?.state === "sent",
                5_000,
            );
        } finally {
            await s.stop();
        }
    });

    it("a transferable share goes to the recipient's USDC account through the wired cold job", async () => {
        await db.pool.query("truncate x402_cold_transfers, x402_incidents cascade");
        await db.pool.query("update x402_controls set paused = false, disabled = false");
        const s = await startService({
            settings: x402Settings({
                x402: { cold_transfer_check_every: "200ms", cold_transfer_threshold_micros: 1 },
            }),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log: silentLog,
        });
        try {
            const tail = await readTail(s.pool);
            const since = new Date(Date.now() - 60_000);
            const { order } = await seedOrder(s.pool, {
                kind: "start",
                state: "redeemed",
                payInto: "allowance",
                allowanceMicros: 1_000_000,
                feeMicros: 3_000,
                amountMicros: 1_013_000,
                createdAt: since,
                paidAt: since,
            });
            await seedPayment(s.pool, order.id, {
                status: "confirmed",
                confirmedAt: since,
                landedSlot: tail.openingSlot,
            });
            await s.pool.query(
                `insert into events (event_id, type, created_at, received_at, order_id, payload)
                 values ($1, 'placement.ready', $2, $2, $3, $4::jsonb)`,
                [
                    randomBytes(8).toString("hex"),
                    since,
                    order.id,
                    JSON.stringify({ order_id: order.id }),
                ],
            );
            const wire = async () =>
                (
                    await s.pool.query<{ wire_tx: string | null }>(
                        "select wire_tx from x402_cold_transfers where amount_micros = 13000",
                    )
                ).rows[0]?.wire_tx ?? null;
            await until(async () => (await wire()) !== null, 5_000);
            const tx = getTransactionDecoder().decode(getBase64Encoder().encode((await wire())!));
            const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
            if (msg.version !== 0) throw new Error(`expected a v0 message, got ${msg.version}`);
            const ix = msg.instructions.find(
                (i) => msg.staticAccounts[i.programAddressIndex] === TOKEN_PROGRAM,
            )!;
            const [source, , destination] = ix.accountIndices!.map((n) => msg.staticAccounts[n]);
            expect(source).toBe(await usdcAta(allowance.address));
            expect(destination).toBe(await usdcAta(recipient.address));
            expect(getTransferCheckedInstructionDataDecoder().decode(ix.data!).amount).toBe(
                13_000n,
            );
        } finally {
            await s.stop();
        }
    });

    it("a closing account reaches closed through the wired close check and close job", async () => {
        const account = await seedAccount(db.pool, {
            state: "open",
            fundedMicros: 1_000_000,
            spentMicros: 1_000_000,
            createdAt: new Date(Date.now() - 20 * MIN),
            handleSha256: randomBytes(32).toString("hex"),
        });
        placementState = "terminated";
        const s = await startService({
            settings: x402Settings({ x402: { close_check_every: "200ms", close_every: "200ms" } }),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log: silentLog,
        });
        try {
            await until(
                async () => (await rowState(s.pool, "x402_accounts", account.id)) === "closed",
                5_000,
            );
        } finally {
            placementState = null;
            await s.stop();
        }
    });

    it("starts no x402 piece when allowance_wallet is empty", async () => {
        const rpc = okRpc();
        const s = await startService({ settings: testSettings(), secrets, rpc, log: silentLog });
        try {
            expect(s.x402Port).toBeNull();
            expect((await readTail(s.pool)).tokenAccount).toBeNull();
            expect(rpc.calls.getAccountInfo).toBe(2); // recipient and refund ATAs, as before
        } finally {
            await s.stop();
        }
    });

    it("SIGHUP is handled before the listeners open, and stop removes the handler", async () => {
        const before = process.listenerCount("SIGHUP");
        let atBoot = -1;
        const rpc = okRpc({
            getBalance: () => {
                atBoot = process.listenerCount("SIGHUP"); // bootChecks runs before any listener binds
                return { value: 1_000_000_000n };
            },
        });
        const s = await startService({ settings: testSettings(), secrets, rpc, log: silentLog });
        await s.stop();
        expect(atBoot).toBe(before + 1);
        expect(process.listenerCount("SIGHUP")).toBe(before);
    });

    it("a bad index on SIGHUP keeps the old copy and alarms x402_reload_failed", async () => {
        const log = memoryLog();
        const s = await startService({
            settings: x402Settings(),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log,
        });
        try {
            writeFileSync(indexPath, "not json");
            process.emit("SIGHUP");
            expect(log.lines.filter((l) => l.alarm === "x402_reload_failed")).toHaveLength(1);
        } finally {
            await s.stop();
            writeFileSync(indexPath, EMPTY_INDEX);
        }
    });

    it("a SIGHUP with the TLS files still bad alarms x402_reload_failed and opens no listener", async () => {
        const log = memoryLog();
        const certPath = path.join(mkdtempSync(path.join(tmpdir(), "bn-tls-")), "server.crt");
        writeFileSync(certPath, "not a certificate");
        const s = await startService({
            settings: x402Settings({ x402: { tls_cert_file: certPath } }),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log,
        });
        try {
            expect(s.x402Port).toBeNull();
            process.emit("SIGHUP");
            const alarms = log.lines.filter((l) => l.alarm === "x402_reload_failed");
            expect(alarms).toHaveLength(1);
            expect(alarms[0]?.problem).toBe("tls_cert_file does not parse");
        } finally {
            await s.stop();
        }
    });

    it("TLS files fixed without a SIGHUP keep terms disabled while no listener is open", async () => {
        const certPath = path.join(mkdtempSync(path.join(tmpdir(), "bn-tls-")), "server.crt");
        writeFileSync(certPath, "not a certificate");
        const s = await startService({
            settings: x402Settings({
                x402: { tls_cert_file: certPath },
                jobs: { alarms_every: "20ms" },
            }),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log: silentLog,
        });
        const terms = async () => {
            const res = await fetch(`http://127.0.0.1:${s.internalPort}/v1/x402/terms`, {
                headers: { authorization: `Bearer ${x402Secrets.paymentsToken}` },
            });
            return (await res.json()) as { enabled: boolean };
        };
        try {
            expect(s.x402Port).toBeNull();
            writeFileSync(certPath, readFileSync(pki.serverCert));
            await afterRuns("x402_tls_check", 1);
            expect((await terms()).enabled).toBe(false);
            process.emit("SIGHUP");
            await until(async () => (await terms()).enabled, 2_000);
        } finally {
            await s.stop();
        }
    });

    it("the TLS check reads the served copy, and a disk copy left unloaded alarms after 10 minutes", async () => {
        const log = memoryLog();
        const certPath = path.join(mkdtempSync(path.join(tmpdir(), "bn-tls-")), "server.crt");
        writeFileSync(certPath, readFileSync(pki.serverCert));
        let shift = 0;
        const s = await startService({
            settings: x402Settings({
                x402: { tls_cert_file: certPath },
                jobs: { alarms_every: "20ms" },
            }),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log,
            now: () => new Date(Date.now() + shift),
        });
        const terms = async () => {
            const res = await fetch(`http://127.0.0.1:${s.internalPort}/v1/x402/terms`, {
                headers: { authorization: `Bearer ${x402Secrets.paymentsToken}` },
            });
            return (await res.json()) as { enabled: boolean };
        };
        const drift = () =>
            log.lines.filter((l) => l.alarm === "x402_reload_failed" && l.file === "tls");
        try {
            expect(s.x402Port).not.toBeNull();
            writeFileSync(certPath, "half a certifi");
            await afterRuns("x402_tls_check", 1);
            expect((await terms()).enabled).toBe(true);
            expect(drift()).toEqual([]);
            shift = 11 * 60_000;
            await until(async () => drift().length > 0, 2_000);
            await afterRuns("x402_tls_check", 3);
            expect(drift()).toHaveLength(1);
            expect(drift()[0]?.problem).toBe(
                "tls files on disk differ from the loaded copy: send SIGHUP",
            );
        } finally {
            await s.stop();
        }
    });

    it("the expiry alarm reads the served certificate, not the disk copy", async () => {
        const log = memoryLog();
        const shortPki = makeTestPki(mkdtempSync(path.join(tmpdir(), "bn-pki-")), { days: 10 });
        const certPath = path.join(mkdtempSync(path.join(tmpdir(), "bn-tls-")), "server.crt");
        writeFileSync(certPath, readFileSync(shortPki.serverCert));
        // The audit job runs at audit_at_utc, so the clock starts just before it
        const target = new Date();
        target.setUTCHours(3, 30, 0, 0);
        if (target.getTime() <= Date.now() + 60_000) target.setUTCDate(target.getUTCDate() + 1);
        const shift = target.getTime() - Date.now() - 1_500;
        const s = await startService({
            settings: x402Settings({
                x402: { tls_cert_file: certPath, client_ca_file: shortPki.ca },
                jobs: { audit_at_utc: "03:30" },
            }),
            secrets: { ...x402Secrets, x402TlsKey: readFileSync(shortPki.serverKey, "utf8") },
            rpc: withBalance(chain.rpc),
            log,
            now: () => new Date(Date.now() + shift),
        });
        try {
            expect(s.x402Port).not.toBeNull();
            writeFileSync(certPath, "half a certifi");
            await until(async () => log.lines.some((l) => l.alarm === "x402_cert_expiry"), 5_000);
            const alarm = log.lines.find((l) => l.alarm === "x402_cert_expiry");
            expect(alarm?.expiring).toEqual(["server"]);
        } finally {
            await s.stop();
        }
    });

    it("the daily audits use the alarms job's background rpc", async () => {
        // The audit job runs at audit_at_utc, so the clock starts just before it
        const target = new Date();
        target.setUTCHours(3, 30, 0, 0);
        if (target.getTime() <= Date.now() + 60_000) target.setUTCDate(target.getUTCDate() + 1);
        const shift = target.getTime() - Date.now() - 1_500;
        jobRpcs.clear();
        const s = await startService({
            settings: x402Settings({ jobs: { audit_at_utc: "03:30", alarms_every: "50ms" } }),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log: silentLog,
            now: () => new Date(Date.now() + shift),
        });
        try {
            await until(async () => jobRpcs.has("auditX402") && jobRpcs.has("alarms"), 5_000);
            const background = jobRpcs.get("alarms");
            expect(jobRpcs.get("reconcile")).toBeDefined();
            expect(jobRpcs.get("reconcile")).not.toBe(background);
            expect(jobRpcs.get("auditInflows")).toBe(background);
            expect(jobRpcs.get("auditX402")).toBe(background);
        } finally {
            await s.stop();
        }
    });

    it("stop waits for a listener still opening and closes it", async () => {
        const probe = createServer();
        await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
        const port = (probe.address() as AddressInfo).port;
        await new Promise((r) => probe.close(r));
        const certPath = path.join(mkdtempSync(path.join(tmpdir(), "bn-tls-")), "server.crt");
        writeFileSync(certPath, "not a certificate");
        const s = await startService({
            settings: x402Settings({
                x402: { tls_cert_file: certPath, listen: `127.0.0.1:${port}` },
            }),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log: silentLog,
        });
        writeFileSync(certPath, readFileSync(pki.serverCert));
        slowListener.ms = 400;
        slowListener.starts.length = 0;
        try {
            process.emit("SIGHUP");
            await s.stop();
            // A listener stop left opening would be serving once its start ends
            expect(slowListener.starts).toHaveLength(1);
            await Promise.allSettled(slowListener.starts);
        } finally {
            slowListener.ms = 0;
        }
        const open = await new Promise<boolean>((resolve) => {
            const c = netConnect(port, "127.0.0.1");
            c.once("connect", () => (c.destroy(), resolve(true)));
            c.once("error", () => resolve(false));
        });
        expect(open).toBe(false);
    });

    it("the hot executor runs with refunds.enabled false", async () => {
        const settings = x402Settings({
            refunds: { enabled: false },
            jobs: { refunds_every: "200ms" },
        });
        const s = await startService({
            settings,
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log: silentLog,
        });
        try {
            const id = await seedAllowanceRefund(s.pool, 300_000);
            await until(
                async () =>
                    ["sent", "signed"].includes((await rowState(s.pool, "refunds", id)) ?? ""),
                5_000,
            );
        } finally {
            await s.stop();
        }
    });

    it("switched off still runs every job and refuses only signing", async () => {
        const s = await startService({
            settings: x402Settings({ x402: { enabled: false } }),
            secrets: x402Secrets,
            rpc: withBalance(chain.rpc),
            log: silentLog,
        });
        try {
            const res = await signerClient(s.x402Port!).reserveAndSign(
                reserveRequest({ accountId: newOrderId() }),
            );
            expect(res.result.case === "refused" && res.result.value.reason).toBe("x402_disabled");
            const account = await seedAccount(s.pool, {
                fundedMicros: 1_000_000,
                heldMicros: 10_000,
            });
            const row = await seedX402Payment(s.pool, {
                accountId: account.id,
                state: "reserved",
                createdAt: new Date(Date.now() - 60_000),
            });
            await until(
                async () => (await rowState(s.pool, "x402_payments", row.id)) === "released",
                5_000,
            );
            await enqueueAllowanceEvent(
                s.pool,
                {
                    startOrderId: account.id,
                    orderId: account.id,
                    phase: "paid",
                    amountMicros: 1_000_000,
                    keptMicros: 0,
                    tx: signature(),
                },
                new Date(),
            );
            await until(
                async () =>
                    (
                        await s.pool.query(
                            "select state from x402_router_events where order_id = $1",
                            [account.id],
                        )
                    ).rows[0]?.state === "sent",
                5_000,
            );
        } finally {
            await s.stop();
        }
    });
});

describe("installReload", () => {
    it("calls the handler on SIGHUP and the remover detaches it", () => {
        const before = process.listenerCount("SIGHUP");
        const onReload = vi.fn();
        const remove = installReload(onReload);
        process.emit("SIGHUP");
        expect(onReload).toHaveBeenCalledTimes(1);
        remove();
        process.emit("SIGHUP");
        expect(onReload).toHaveBeenCalledTimes(1);
        expect(process.listenerCount("SIGHUP")).toBe(before);
    });
});

describe("indexHolder", () => {
    const entry = (host: string) =>
        JSON.stringify({
            method: "POST",
            host,
            prefix: "/v1/",
            url: `https://${host}/v1/`,
            payTo: TEST_PAYTO,
        });

    it("keeps the old copy on a bad file and fires x402_reload_failed", () => {
        const dir = mkdtempSync(path.join(tmpdir(), "bn-pay-index-"));
        try {
            const file = path.join(dir, "x402-index.json");
            const text = (hosts: string[]) => `{"v":1,"services":[${hosts.map(entry).join(",")}]}`;
            writeFileSync(file, text(["a.example"]));
            const log = memoryLog();
            const holder = indexHolder(file, log, parseIndex(readFileSync(file, "utf8"), file));
            expect(holder.current().size).toBe(1);

            writeFileSync(file, "not json");
            expect(holder.reload()).toBe(false);
            expect(holder.current().size).toBe(1);
            expect(log.lines.filter((l) => l.alarm === "x402_reload_failed")).toHaveLength(1);

            writeFileSync(file, text(["a.example", "b.example"]));
            expect(holder.reload()).toBe(true);
            expect(holder.current().size).toBe(2);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("deploy notes", () => {
    it("cover the x402 setup", () => {
        const readme = readFileSync("deploy/README.md", "utf8");
        for (const s of [
            "127.0.0.1:8449",
            "/etc/bugnet/internal-ca.pem",
            "/etc/bugnet/payments/x402-server.pem",
            "x402-index.json",
            "BUGNET_ALLOWANCE_KEY",
            "BUGNET_X402_TLS_KEY",
            "keys fund --create-allowance-ata",
            "systemctl kill -s HUP",
            "mtls init --renew --from",
            "allowance_claim = true",
            "payments_timeout",
            "x402 incident resolve",
            "x402 refunds hold",
            "keys drain --allowance",
            "x402_resign_waiting",
            "x402_cold_transfer_failed",
        ]) {
            expect(readme).toContain(s);
        }
    });

    it("x402 setup names the enabled switch, the key copy and the TLS files", () => {
        const text = readFileSync(
            path.join(import.meta.dirname, "..", "deploy", "README.md"),
            "utf8",
        );
        const setup = text
            .slice(text.indexOf("## 10."), text.indexOf("## 11."))
            .replace(/\s+/g, " ");
        expect(setup).not.toContain("the key it prints");
        expect(setup).toContain("[x402] enabled = true");
        expect(setup).toContain("bugnet-dev mtls init --out");
        expect(setup).toContain("/etc/bugnet/payments/x402-server.pem");
        expect(setup).toContain("BUGNET_X402_TLS_KEY=");
        expect(setup).toContain("kill -s HUP");
    });

    it("the key rotation stops the unit before the allowance drain", () => {
        const text = readFileSync(
            path.join(import.meta.dirname, "..", "deploy", "README.md"),
            "utf8",
        );
        const words = text.replace(/\s+/g, " ");
        const stop = words.indexOf("sudo systemctl stop bugnet-payments@<version>");
        const drain = words.indexOf("pcli keys drain --allowance", stop);
        expect(stop).toBeGreaterThan(-1);
        expect(drain).toBeGreaterThan(stop);
        expect(
            words.indexOf("sudo systemctl start bugnet-payments@<version>", drain),
        ).toBeGreaterThan(drain);
        expect(words).toContain("expect an `unknown_change` incident");
    });

    it("run every database command against the deploy settings, never the dev default", () => {
        for (const file of ["README.md", "x402-mainnet-tests.md"]) {
            const text = readFileSync(path.join(import.meta.dirname, "..", "deploy", file), "utf8");
            const words = text.replace(/\s+/g, " ");
            expect(words, file).not.toMatch(
                /pnpm cli (x402|manual|refunds|keys drain --allowance)/,
            );
            expect(text, file).toContain("pcli() {");
            expect(text, file).toContain("-config /etc/bugnet/payments.toml");
        }
    });
});

describe("router wiring", () => {
    let chain: FakeChain;
    beforeEach(async () => {
        chain = await startFakeChain({ autoFinalize: true });
        for (const [ata, owner] of owners)
            chain.setTokenAccount({ address: ata, owner, amount: 0n });
        chain.fundLamports((await testSigner(5)).address, 1_000_000_000n);
    });
    afterEach(() => chain.close());
    const startLine = (log: ReturnType<typeof memoryLog>) =>
        log.lines.find((l) => l.msg === "payments started");
    const listed = (urls: string[]): Secrets => ({
        ...secrets,
        rpcUrls: urls,
        rpcUrlsFrom: "BUGNET_SOLANA_RPC_URLS",
    });
    const dead: RpcTransport = (async () => netFail()) as RpcTransport;

    it("startService with only BUGNET_SOLANA_RPC_URL runs single mode as today", async () => {
        const log = memoryLog();
        const s = await startService({
            settings,
            secrets: { ...secrets, rpcUrls: [chain.url] },
            log,
        });
        try {
            expect(startLine(log)?.rpc).toMatchObject({ mode: "single", endpoints: ["rpc1"] });
            expect(chain.calls()[0]?.method).toBe("getGenesisHash");
        } finally {
            await s.stop();
        }
    });

    it("startService reads the list and routes around a dead endpoint", async () => {
        const log = memoryLog();
        const live = createDefaultRpcTransport({ url: chain.url });
        const s = await startService({
            settings,
            log,
            secrets: listed(["https://a.example/", "https://b.example/"]),
            rpcTransportFor: (name) => (name === "rpc1" ? dead : live),
        });
        try {
            expect(startLine(log)?.rpc).toEqual({
                mode: "routed",
                endpoints: ["rpc1", "rpc2"],
                domains: 2,
                absenceQuorum: 2,
                sendFanout: 1,
            });
            expect(chain.calls().some((c) => c.method === "getBalance")).toBe(true);
            expect(chain.calls().some((c) => c.method === "getAccountInfo")).toBe(true);
        } finally {
            await s.stop();
        }
    });

    it("startService warns once when both RPC variables are set", async () => {
        const log = memoryLog();
        const s = await startService({
            settings,
            log,
            secrets: { ...listed([chain.url]), rpcSingleIgnored: true },
        });
        try {
            const warns = log.lines.filter(
                (l) =>
                    l.msg ===
                    "rpc BUGNET_SOLANA_RPC_URL is ignored while BUGNET_SOLANA_RPC_URLS is set",
            );
            expect(warns).toHaveLength(1);
            expect(JSON.stringify(warns[0])).not.toContain(chain.url);
        } finally {
            await s.stop();
        }
    });

    it("startService starts while an endpoint stalls its history checks", async () => {
        // An attempt far longer than the start may take, so a start that waited for the stalled
        // run could not pass
        const slow = testSettings({
            solana: { rpc_timeout: "15s", rpc: { attempt_timeout: "5s" } },
        });
        const live = createDefaultRpcTransport({ url: chain.url });
        const stalled: string[] = [];
        const stalling = fakeEndpoint("stalls", (method) => {
            if (method === "getGenesisHash") return rpcOk(MAINNET_GENESIS);
            if (method === "getEpochInfo") {
                return rpcOk({
                    absoluteSlot: chain.slot(),
                    blockHeight: chain.height(),
                    epoch: 0n,
                    slotIndex: chain.slot(),
                    slotsInEpoch: 432_000n,
                    transactionCount: 0n,
                });
            }
            stalled.push(method);
            return stall();
        });
        let router: RouterTransport | undefined;
        const s = await startService({
            settings: slow,
            log: silentLog,
            secrets: listed(["https://a.example/", "https://b.example/"]),
            rpcTransportFor: (name) => (name === "rpc1" ? live : stalling.transport),
            onRouter: (r) => (router = r),
        });
        try {
            expect(stalled).not.toEqual([]);
            expect((await health(s.internalPort)).status).toBe(200);
            const history = () => router!.snapshot().endpoints[1]!.checks.history;
            expect(history()).toBe("unchecked");
            await until(async () => history() === "error", 10_000);
        } finally {
            await s.stop();
        }
    });

    it("the watch-only jobs use the background lane", async () => {
        const live = createDefaultRpcTransport({ url: chain.url });
        let router: RouterTransport | undefined;
        const log = memoryLog();
        const s = await startService({
            settings: testSettings({
                alarms: { fee_payer_min_lamports: 2_000_000_000 },
                jobs: { alarms_every: "50ms", reconcile_every: "50ms" },
            }),
            log,
            secrets: listed(["https://a.example/", "https://b.example/"]),
            rpcTransportFor: () => live,
            onRouter: (r) => (router = r),
        });
        // The router's own checks count as background too, so only the money lane tells the jobs
        // apart
        const lanes = () => {
            const sum = { money: 0, background: 0 };
            for (const e of router!.snapshot().endpoints) {
                sum.money += e.laneRequests.money;
                sum.background += e.laneRequests.background;
            }
            return sum;
        };
        const balances = () => chain.calls().filter((c) => c.method === "getBalance").length;
        try {
            const before = lanes();
            const booted = balances();
            await until(async () => balances() >= booted + 3, 5_000);
            expect(log.lines.some((l) => l.alarm === "fee_payer_sol_low")).toBe(true);
            const alarmed = lanes();
            expect(alarmed.money).toBe(before.money);
            expect(alarmed.background).toBeGreaterThanOrEqual(before.background + 3);

            await seedSettling();
            await until(async () => lanes().money >= alarmed.money + 2, 5_000);
        } finally {
            await s.stop();
        }
    });

    it("the deposit job's reads and the balance route use the background lane", async () => {
        const live = createDefaultRpcTransport({ url: chain.url });
        let router: RouterTransport | undefined;
        const now = Date.now();
        const { order } = await seedOrder(db.pool, {
            createdAt: new Date(now - MIN),
            expiresAt: new Date(now + 10 * MIN),
        });
        await ensureDeposit(db.pool, depositKeysFrom(secrets, 1)!, order, new Date(now - MIN));
        const s = await startService({
            settings: testSettings({ deposits: { busy_every: "50ms", idle_every: "50ms" } }),
            log: memoryLog(),
            secrets: listed(["https://a.example/", "https://b.example/"]),
            rpcTransportFor: () => live,
            onRouter: (r) => (router = r),
        });
        const lanes = () => {
            const sum = { money: 0, background: 0 };
            for (const e of router!.snapshot().endpoints) {
                sum.money += e.laneRequests.money;
                sum.background += e.laneRequests.background;
            }
            return sum;
        };
        const reads = () => chain.calls().filter((c) => c.method === "getMultipleAccounts").length;
        try {
            // Taken together, so the reads waited for all come after the lane counts
            const before = lanes();
            const booted = reads();
            await until(async () => reads() >= booted + 2, 5_000);
            const read = lanes();
            expect(read.money).toBe(before.money);
            expect(read.background).toBeGreaterThanOrEqual(before.background + 2);
            const owner = (await testSigner(31)).address;
            const res = await fetch(
                `http://127.0.0.1:${s.publicPort}/o/${order.id}/balance?owner=${owner}`,
            );
            expect(res.status).toBe(200);
            expect(chain.calls().some((c) => c.method === "getAccountInfo")).toBe(true);
            expect(lanes().money).toBe(before.money);
        } finally {
            await s.stop();
        }
    });

    it("startService refuses a devnet endpoint", async () => {
        const devnet = fakeEndpoint("devnet", (method) =>
            method === "getGenesisHash"
                ? rpcOk("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG")
                : netFail(),
        );
        const log = memoryLog();
        const started = startService({
            settings,
            log,
            secrets: { ...listed(["https://a.example/"]), rpcSingleIgnored: true },
            rpcTransportFor: () => devnet.transport,
        });
        await expect(started).rejects.toBeInstanceOf(BootCheckError);
        await expect(started).rejects.toThrow("RPC endpoint rpc1 is not on Solana mainnet");
        // The line that explains which URL counted shows even though the start failed
        expect(
            log.lines.filter(
                (l) =>
                    l.msg ===
                    "rpc BUGNET_SOLANA_RPC_URL is ignored while BUGNET_SOLANA_RPC_URLS is set",
            ),
        ).toHaveLength(1);
    });

    it("startService warns when two URLs share one domain", async () => {
        const log = memoryLog();
        const live = createDefaultRpcTransport({ url: chain.url });
        const s = await startService({
            settings,
            log,
            secrets: listed(["https://a.x.example/", "https://b.x.example/"]),
            rpcTransportFor: () => live,
        });
        try {
            expect(startLine(log)?.rpc).toMatchObject({ domains: 1, absenceQuorum: 1 });
            expect(log.lines.filter((l) => l.msg === "rpc absence quorum is 1")).toHaveLength(1);
        } finally {
            await s.stop();
        }
    });

    it("stop flushes router usage", async () => {
        const s = await startService({
            settings,
            log: silentLog,
            secrets: { ...secrets, rpcUrls: [chain.url] },
        });
        await s.stop();
        const rows = await db.pool.query<{ endpoint: string }>("select endpoint from rpc_usage");
        expect(rows.rows.map((r) => r.endpoint)).toContain("rpc1");
    });
});
