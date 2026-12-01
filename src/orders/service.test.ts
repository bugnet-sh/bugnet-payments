import { randomBytes } from "node:crypto";
import { getBase58Decoder } from "@solana/kit";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import {
    create,
    get,
    post,
    terms,
    testApp,
    type TestApp,
    until,
    withHints,
} from "../testing/app.ts";
import {
    seedAllowanceOrder,
    seedOrder,
    seedPayment,
    seedSharedPayment,
} from "../testing/orders.ts";
import { signedPayment } from "../testing/payment.ts";
import { agentPin, seedAccount, seedFunding, seedService, TEST_PAYTO } from "../testing/x402.ts";
import { setControls } from "../x402/controls.ts";
import { readPool } from "../x402/ledger.ts";
import type { OrderRequest } from "./types.ts";
import type { StoredX402Setup, X402ServicePin } from "../x402/types.ts";
import { claimHash, newClaim, sealClaim } from "./claim.ts";
import { newOrderId } from "./ids.ts";
import { abandonOrder } from "./service.ts";
import { DepositKeys } from "../deposits/keys.ts";
import { ensureDeposit, insertTransfers } from "../deposits/store.ts";
import { blockedAmong } from "../x402/controls.ts";
import { findOrder, insertOrder, lockOrder, setOrderState } from "./store.ts";
import type { OrderRow } from "./types.ts";

const KEY = "toolu_01ABCDEFGHIJKLMNOPQRSTUV";
const HANDLE = "6e84ff9f1b031bc128494c91a9e0286578046eb6499d6e4e89a970813b2982a5";
const START = new Date("2030-01-01T00:00:00Z");

let app: TestApp;

beforeAll(async () => {
    app = await testApp({ now: START, x402: { enabled: true }, allowanceClaim: true });
});
afterAll(async () => {
    await app.close();
});
beforeEach(() => {
    app.now.set(START);
});

function after(ms: number): Date {
    return new Date(app.now.get().getTime() + ms);
}

// seedOrder's own times follow the wall clock, which is years before the frozen app clock
function seed(over: Partial<OrderRow> = {}): Promise<{ order: OrderRow; claim: string }> {
    return seedOrder(app.pool, {
        createdAt: app.now.get(),
        expiresAt: after(15 * 60_000),
        ...over,
    });
}

function seedPaid(over: Partial<OrderRow> = {}): Promise<{ order: OrderRow; claim: string }> {
    return seed({ state: "paid", paidAt: app.now.get(), payer: "P", ...over });
}

async function stateOf(id: string) {
    return (await findOrder(app.pool, id))!.state;
}

function lateLines(orderId: string): Record<string, unknown>[] {
    return app.log.lines.filter(
        (l) => l.msg === "impossible late payment" && l.orderId === orderId,
    );
}

async function lockWaiters(): Promise<number> {
    const res = await app.pool.query(
        `select count(*)::int as n from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
    );
    return res.rows[0].n;
}

function tokenClaims(token: string): unknown {
    return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
}

describe("create and replay", () => {
    it("creates an order with a claim and a challenge", async () => {
        const r = await post(app, "/v1/orders", create());
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({
            status: "payment_required",
            orderId: expect.stringMatching(/^ord_[a-z2-7]{26}$/),
            claim: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
            kind: "start",
            allowanceMicros: 0,
        });
        expect(r.body.payUrl).toBe(`${app.settings.http.public_url}/o/${r.body.orderId}`);
        expect(r.body.paymentRequired.accepts[0].extra.memo).toBe(r.body.orderId);
        expect(r.body.paymentRequired.resource.description).toBe(
            "Bugnet sandbox 2 vCPU / 2 GiB, 10 min",
        );
        const stored = (await findOrder(app.pool, r.body.orderId))!;
        expect(stored).toMatchObject({
            state: "unpaid",
            kind: "start",
            packageId: "pkg-test",
            amountMicros: 10_000,
            handleSha256: null,
            idempotencyKey: null,
            expiresAt: after(15 * 60_000),
        });
        expect(stored.claimSha256).toEqual(claimHash(r.body.claim));
        expect(stored.claimBox).not.toBeNull();
    });

    it("replays a create with the same key and terms, including the claim", async () => {
        const a = await post(app, "/v1/orders", create({ idempotencyKey: KEY + "a" }));
        const b = await post(app, "/v1/orders", create({ idempotencyKey: KEY + "a" }));
        expect(b.body.status).toBe("payment_required");
        expect(b.body.orderId).toBe(a.body.orderId);
        expect(b.body.claim).toBe(a.body.claim);
    });

    it("never returns the claim to an orderId lookup or another idempotency key", async () => {
        const a = await post(app, "/v1/orders", create({ idempotencyKey: KEY + "b" }));
        const byId = await post(app, "/v1/orders", { ...create(), orderId: a.body.orderId });
        expect(byId.body).toMatchObject({ status: "payment_required", orderId: a.body.orderId });
        expect(byId.body).not.toHaveProperty("claim");
        const otherKey = await post(app, "/v1/orders", {
            ...create({ idempotencyKey: "toolu_01ZZZZZZZZZZZZZZZZZZZZZZZZ" }),
            orderId: a.body.orderId,
        });
        expect(otherKey.body).toMatchObject({ status: "payment_required" });
        expect(otherKey.body).not.toHaveProperty("claim");
        expect(JSON.stringify([byId.body, otherKey.body])).not.toContain(a.body.claim);
    });

    it("creates one order for concurrent creates with one key", async () => {
        const [a, b] = await Promise.all([
            post(app, "/v1/orders", create({ idempotencyKey: KEY + "c" })),
            post(app, "/v1/orders", create({ idempotencyKey: KEY + "c" })),
        ]);
        expect(a!.body.status).toBe("payment_required");
        expect(b!.body.orderId).toBe(a!.body.orderId);
        expect(b!.body.claim).toBe(a!.body.claim);
        const n = await app.pool.query(
            "select count(*)::int as n from orders where idempotency_key = $1",
            [KEY + "c"],
        );
        expect(n.rows[0].n).toBe(1);
    });

    it("answers a create that lost the insert race on its key as a replay", async () => {
        const id = newOrderId();
        const claim = newClaim();
        const other = await app.pool.connect();
        try {
            await other.query("begin");
            await insertOrder(other, {
                id,
                kind: "start",
                packageId: "pkg-test",
                amountMicros: 10_000,
                handleSha256: null,
                description: "Bugnet sandbox 2 vCPU / 2 GiB, 10 min",
                claimSha256: claimHash(claim)!,
                claimBox: sealClaim(app.secrets.claimKey, id, claim),
                idempotencyKey: KEY + "d",
                expiresAt: after(15 * 60_000),
                payInto: "cold",
                allowanceMicros: 0,
                feeMicros: 0,
                x402Setup: null,
            });
            const racing = post(app, "/v1/orders", create({ idempotencyKey: KEY + "d" }));
            // The create must wait on the uncommitted key, or the unique violation is not reached
            await until(async () => (await lockWaiters()) === 1, 5_000);
            await other.query("commit");
            const r = await racing;
            expect(r.body).toMatchObject({ status: "payment_required", orderId: id, claim });
        } finally {
            other.release();
        }
    });

    it("refuses the same key with different terms", async () => {
        const a = await post(app, "/v1/orders", create({ idempotencyKey: KEY + "e" }));
        const b = await post(
            app,
            "/v1/orders",
            create({ idempotencyKey: KEY + "e", amountMicros: 10_001 }),
        );
        expect(b.status).toBe(200);
        expect(b.body).toEqual({
            status: "refused",
            orderId: a.body.orderId,
            kind: "start",
            reason: "idempotency_conflict",
        });
    });

    it("ignores a key shorter than 16 characters", async () => {
        const a = await post(app, "/v1/orders", create({ idempotencyKey: "k1" }));
        const b = await post(app, "/v1/orders", create({ idempotencyKey: "k1" }));
        expect(a.body.status).toBe("payment_required");
        expect(b.body.status).toBe("payment_required");
        expect(b.body.orderId).not.toBe(a.body.orderId);
        expect((await findOrder(app.pool, a.body.orderId))!.idempotencyKey).toBeNull();
    });

    it("answers order_expired once an unpaid order reaches its expiry", async () => {
        const a = await post(app, "/v1/orders", create({ idempotencyKey: KEY + "f" }));
        app.now.set(after(15 * 60_000));
        const replay = await post(app, "/v1/orders", create({ idempotencyKey: KEY + "f" }));
        expect(replay.body).toEqual({
            status: "refused",
            orderId: a.body.orderId,
            kind: "start",
            reason: "order_expired",
        });
        const byClaim = await post(app, "/v1/orders", {
            orderId: a.body.orderId,
            claim: a.body.claim,
        });
        expect(byClaim.body).toEqual({
            status: "refused",
            orderId: a.body.orderId,
            kind: "start",
            reason: "order_expired",
        });
    });

    it("refuses an unknown or malformed orderId", async () => {
        const unknown = newOrderId();
        expect((await post(app, "/v1/orders", { ...create(), orderId: unknown })).body).toEqual({
            status: "refused",
            orderId: unknown,
            reason: "order_unknown",
        });
        expect((await post(app, "/v1/orders", { ...create(), orderId: "ord_X" })).body).toEqual({
            status: "refused",
            reason: "order_unknown",
        });
    });
});

describe("validation", () => {
    it.each([
        ["a missing kind", { kind: undefined }],
        ["an unknown kind", { kind: "stop" }],
        ["a missing package", { packageId: undefined }],
        ["a package with a slash", { packageId: "pkg/test" }],
        ["a package of 65 characters", { packageId: "p".repeat(65) }],
        ["a missing amount", { amountMicros: undefined }],
        ["a zero amount", { amountMicros: 0 }],
        ["a fractional amount", { amountMicros: 1.5 }],
        ["an amount above the maximum", { amountMicros: 100_000_001 }],
        ["a missing description", { description: undefined }],
        ["an empty description", { description: "" }],
        ["a description of 201 characters", { description: "d".repeat(201) }],
        ["a description with a newline", { description: "Bugnet\nsandbox" }],
        ["a start with a handle", { handleSha256: HANDLE }],
        ["an extend without a handle", { kind: "extend" }],
        [
            "an extend with an upper-case handle",
            { kind: "extend", handleSha256: HANDLE.toUpperCase() },
        ],
        ["a malformed claim", { claim: "short" }],
        ["a key of 201 characters", { idempotencyKey: "k".repeat(201) }],
        ["an orderId that is not a string", { orderId: 7 }],
    ])("refuses %s as bad_request", async (_n, over) => {
        const r = await post(app, "/v1/orders", { ...create(), ...over });
        expect(r.status).toBe(400);
        expect(r.body).toEqual({ status: "refused", reason: "bad_request" });
    });

    it("refuses a body that is not an object", async () => {
        for (const body of [null, [], "order", 3]) {
            const r = await post(app, "/v1/orders", body);
            expect(r.status).toBe(400);
            expect(r.body).toEqual({ status: "refused", reason: "bad_request" });
        }
    });

    it("validates the optional terms of a redeem", async () => {
        const { order, claim } = await seedPaid();
        const r = await post(app, "/v1/orders", { orderId: order.id, claim, amountMicros: -1 });
        expect(r.status).toBe(400);
        expect(await stateOf(order.id)).toBe("paid");
    });
});

describe("redeem", () => {
    it("redeems a paid order for the claim holder from stored terms", async () => {
        const { order, claim } = await seedPaid();
        const r = await post(app, "/v1/orders", { ...terms(order), orderId: order.id, claim });
        expect(r.body).toMatchObject({
            status: "paid",
            orderId: order.id,
            payer: "P",
            kind: "start",
            packageId: "pkg-test",
            amountMicros: 10_000,
        });
        expect(r.body).not.toHaveProperty("handleSha256");
        expect(tokenClaims(r.body.orderToken)).toEqual({
            order_id: order.id,
            kind: "start",
            package_id: "pkg-test",
            amount_micros: 10_000,
            expires_at: new Date(app.now.get().getTime() + 600_000).toISOString(),
        });
        expect(await findOrder(app.pool, order.id)).toMatchObject({
            state: "redeemed",
            redeemedAt: app.now.get(),
            tokenExpiresAt: after(600_000),
        });
        app.now.set(after(60_000));
        const again = await post(app, "/v1/orders", { ...terms(order), orderId: order.id, claim });
        expect(again.body.orderToken).toBe(r.body.orderToken);
    });

    it("redeems with orderId and claim alone", async () => {
        const { order, claim } = await seedPaid({
            kind: "extend",
            packageId: "ext-10m",
            handleSha256: HANDLE,
        });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toMatchObject({
            status: "paid",
            kind: "extend",
            packageId: "ext-10m",
            amountMicros: 10_000,
            handleSha256: HANDLE,
        });
        expect(tokenClaims(r.body.orderToken)).toMatchObject({ handle_sha256: HANDLE });
    });

    it("puts allowance_micros in the token only when allowance_claim is on", async () => {
        const flag = app.settings.router;
        const was = flag.allowance_claim;
        try {
            for (const on of [true, false]) {
                flag.allowance_claim = on;
                const { order, claim } = await seedPaid({
                    allowanceMicros: 500_000,
                    feeMicros: 3_000,
                    amountMicros: 503_000,
                    payInto: "allowance",
                });
                await seedAccount(app.pool, { id: order.id, handleSha256: null });
                const r = await post(app, "/v1/orders", { orderId: order.id, claim });
                expect(r.body.status).toBe("paid");
                const claims = tokenClaims(r.body.orderToken) as Record<string, unknown>;
                if (on) expect(claims.allowance_micros).toBe(500_000);
                else expect(claims).not.toHaveProperty("allowance_micros");
            }
        } finally {
            flag.allowance_claim = was;
        }
    });

    it("puts fee_micros in a start token only when fee_claim is on, off by default", async () => {
        const flag = app.settings.router;
        const was = flag.fee_claim;
        expect(was).toBe(false);
        try {
            for (const on of [true, false]) {
                flag.fee_claim = on;
                const { order, claim } = await seedPaid({
                    allowanceMicros: 500_000,
                    feeMicros: 3_000,
                    amountMicros: 553_000,
                    payInto: "allowance",
                });
                await seedAccount(app.pool, { id: order.id, handleSha256: null });
                const r = await post(app, "/v1/orders", { orderId: order.id, claim });
                expect(r.body.status).toBe("paid");
                const claims = tokenClaims(r.body.orderToken) as Record<string, unknown>;
                if (on)
                    expect(claims).toMatchObject({ allowance_micros: 500_000, fee_micros: 3_000 });
                else expect(claims).not.toHaveProperty("fee_micros");
            }
        } finally {
            flag.fee_claim = was;
        }
    });

    describe("issued_at claim", () => {
        async function redeem(on: boolean, order: Partial<OrderRow>) {
            const flag = app.settings.router;
            const was = flag.token_issued_at;
            try {
                flag.token_issued_at = on;
                const seeded = await seedPaid(order);
                const r = await post(app, "/v1/orders", {
                    orderId: seeded.order.id,
                    claim: seeded.claim,
                });
                expect(r.body.status).toBe("paid");
                return tokenClaims(r.body.orderToken) as Record<string, unknown>;
            } finally {
                flag.token_issued_at = was;
            }
        }

        it("is off by default, because the production router refuses unknown claims", async () => {
            expect(app.settings.router.token_issued_at).toBe(false);
            expect("issued_at" in (await redeem(false, {}))).toBe(false);
        });

        it("stamps a start token with the time it is signed", async () => {
            const claims = await redeem(true, {});
            expect(claims.issued_at).toBe(app.now.get().toISOString());
        });

        it("keeps the first redemption's time when the token is fetched again", async () => {
            const flag = app.settings.router;
            const was = flag.token_issued_at;
            const start = app.now.get();
            try {
                flag.token_issued_at = true;
                const seeded = await seedPaid({});
                const body = { orderId: seeded.order.id, claim: seeded.claim };
                const first = await post(app, "/v1/orders", body);
                app.now.set(new Date(start.getTime() + 30_000));
                const again = await post(app, "/v1/orders", body);
                expect(again.body.status).toBe("paid");
                const claims = tokenClaims(again.body.orderToken) as Record<string, unknown>;
                expect(claims.issued_at).toBe(start.toISOString());
                expect(claims.issued_at).toBe(
                    (tokenClaims(first.body.orderToken) as Record<string, unknown>).issued_at,
                );
            } finally {
                flag.token_issued_at = was;
                app.now.set(start);
            }
        });

        it("leaves an extend token without it", async () => {
            const claims = await redeem(true, {
                kind: "extend",
                packageId: "ext-10m",
                handleSha256: HANDLE,
            });
            expect("issued_at" in claims).toBe(false);
        });
    });

    describe("payer claims", () => {
        const b58 = (n: number, len: 32 | 64) => getBase58Decoder().decode(Buffer.alloc(len, n));
        const PAYER = b58(9, 32);
        let seq = 1;
        const nextTx = () => b58(seq++, 64);
        const BASE_KEYS = ["order_id", "kind", "package_id", "amount_micros", "expires_at"];

        async function redeemWith(
            on: boolean,
            order: Partial<OrderRow>,
            payment: { payer: string; txSignature: string } | null,
        ): Promise<Record<string, unknown>> {
            const flag = app.settings.router;
            const was = flag.token_payer_claims;
            try {
                flag.token_payer_claims = on;
                const seeded = await seedPaid(order);
                if (payment !== null) await seedPayment(app.pool, seeded.order.id, payment);
                const r = await post(app, "/v1/orders", {
                    orderId: seeded.order.id,
                    claim: seeded.claim,
                });
                expect(r.body.status).toBe("paid");
                return tokenClaims(r.body.orderToken) as Record<string, unknown>;
            } finally {
                flag.token_payer_claims = was;
            }
        }

        it("is off by default and leaves the claim set unchanged", async () => {
            expect(app.settings.router.token_payer_claims).toBe(false);
            const tx = nextTx();
            const claims = await redeemWith(
                false,
                { payer: PAYER },
                { payer: PAYER, txSignature: tx },
            );
            expect(Object.keys(claims)).toEqual(BASE_KEYS);
        });

        it("adds payer, fee_payer and tx to a start token", async () => {
            const tx = nextTx();
            const claims = await redeemWith(
                true,
                { payer: PAYER },
                { payer: PAYER, txSignature: tx },
            );
            expect(Object.keys(claims)).toEqual([...BASE_KEYS, "payer", "fee_payer", "tx"]);
            expect(claims).toMatchObject({
                payer: PAYER,
                fee_payer: app.feePayer.address,
                tx,
            });
        });

        it("adds them to an extend token", async () => {
            const tx = nextTx();
            const claims = await redeemWith(
                true,
                { kind: "extend", packageId: "ext-10m", handleSha256: HANDLE, payer: PAYER },
                { payer: PAYER, txSignature: tx },
            );
            expect(Object.keys(claims)).toEqual([
                ...BASE_KEYS,
                "handle_sha256",
                "payer",
                "fee_payer",
                "tx",
            ]);
            expect(claims).toMatchObject({ payer: PAYER, fee_payer: app.feePayer.address, tx });
        });

        it("drops all three and warns once when the stored payer is not canonical", async () => {
            const before = app.log.lines.length;
            const claims = await redeemWith(
                true,
                { payer: "P" },
                { payer: "P", txSignature: nextTx() },
            );
            expect(Object.keys(claims)).toEqual(BASE_KEYS);
            const warns = app.log.lines
                .slice(before)
                .filter((l) => l.msg === "order token payer claims dropped");
            expect(warns).toHaveLength(1);
        });

        it("takes payer from payments.payer, not orders.payer", async () => {
            const other = b58(11, 32);
            const claims = await redeemWith(
                true,
                { payer: other },
                { payer: PAYER, txSignature: nextTx() },
            );
            expect(claims.payer).toBe(PAYER);
            expect(claims.payer).not.toBe(other);
        });

        it("drops all three when the order has no payment row", async () => {
            const claims = await redeemWith(true, { payer: PAYER }, null);
            expect(Object.keys(claims)).toEqual(BASE_KEYS);
        });
    });

    it("fails an allowance order that has no payment row, and issues no token", async () => {
        const { order, claim } = await seedAllowanceOrder(app.pool, {
            state: "paid",
            paidAt: app.now.get(),
            createdAt: app.now.get(),
            expiresAt: after(15 * 60_000),
            payer: null,
        });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.status).toBe(500);
        expect(
            app.log.lines.some(
                (l) =>
                    l.msg === "handler failed" &&
                    (l.err as { message?: string }).message ===
                        `paid order ${order.id} has no payer or payment`,
            ),
        ).toBe(true);
    });

    it("carries the payment response when the order has a payment", async () => {
        const { order, claim } = await seedPaid();
        const payment = await seedPayment(app.pool, order.id, { payer: "P" });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body.paymentResponse).toEqual({
            success: true,
            transaction: payment.txSignature,
            network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
            payer: "P",
        });
    });

    it("refuses a present but different handleSha256", async () => {
        const { order, claim } = await seedPaid({
            kind: "extend",
            packageId: "ext-10m",
            handleSha256: HANDLE,
        });
        const r = await post(app, "/v1/orders", {
            orderId: order.id,
            claim,
            handleSha256: "0".repeat(64),
        });
        expect(r.body).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "extend",
            reason: "terms_mismatch",
        });
        expect(await stateOf(order.id)).toBe("paid");
    });

    it.each([
        ["wrong claim", { claim: newClaim() }, { status: "refused", reason: "claim_mismatch" }],
        [
            "no claim on a paid order",
            { claim: undefined },
            { status: "refused", reason: "paid_claim_required" },
        ],
        [
            "changed amount",
            { amountMicros: 10_001 },
            { status: "refused", reason: "terms_mismatch" },
        ],
    ])("refuses %s", async (_n, over, want) => {
        const { order, claim } = await seedPaid();
        const r = await post(app, "/v1/orders", {
            ...terms(order),
            orderId: order.id,
            claim,
            ...over,
        });
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ ...want, orderId: order.id, kind: "start" });
        expect(await stateOf(order.id)).toBe("paid");
    });

    it("refuses a redeem that waited on the lock while the order went to refunding", async () => {
        const { order, claim } = await seedPaid();
        await seedPayment(app.pool, order.id);
        const a = await app.pool.connect();
        try {
            await a.query("begin");
            await lockOrder(a, order.id);
            const redeem = post(app, "/v1/orders", { orderId: order.id, claim });
            // The redeem must wait on the row lock before A commits, or the race is not exercised
            await until(async () => (await lockWaiters()) === 1, 5_000);
            await setOrderState(a, order.id, "paid", "refunding");
            await a.query("commit");
            const r = await redeem;
            expect(r.body).toEqual({
                status: "refused",
                orderId: order.id,
                kind: "start",
                reason: "order_closed",
            });
            expect(r.body).not.toHaveProperty("orderToken");
            expect(await findOrder(app.pool, order.id)).toMatchObject({
                state: "refunding",
                tokenExpiresAt: null,
            });
        } finally {
            a.release();
        }
    });

    it("never answers payment_required for a paid order", async () => {
        const a = await post(app, "/v1/orders", create({ idempotencyKey: KEY + "g" }));
        await setOrderState(app.pool, a.body.orderId, "unpaid", "settling", { payer: "P" });
        await setOrderState(app.pool, a.body.orderId, "settling", "paid", {
            paidAt: app.now.get(),
        });
        const replay = await post(app, "/v1/orders", create({ idempotencyKey: KEY + "g" }));
        expect(replay.body).toEqual({
            status: "refused",
            orderId: a.body.orderId,
            kind: "start",
            reason: "paid_claim_required",
        });
        const byId = await post(app, "/v1/orders", { ...create(), orderId: a.body.orderId });
        expect(byId.body.reason).toBe("paid_claim_required");
    });

    it("answers settling to a claim holder while settling", async () => {
        const { order, claim } = await seed({ state: "settling", payer: "P" });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "start",
            reason: "settling",
        });
        const stranger = await post(app, "/v1/orders", { ...terms(order), orderId: order.id });
        expect(stranger.body.reason).toBe("paid_claim_required");
    });

    it("answers an unpaid order's claim holder with payment_required and no claim", async () => {
        const { order, claim } = await seed();
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toMatchObject({ status: "payment_required", orderId: order.id });
        expect(r.body).not.toHaveProperty("claim");
    });

    it("refuses a redeem when the payment was recorded after expiry", async () => {
        const t0 = new Date(app.now.get().getTime() - 60_000);
        const { order, claim } = await seedPaid({
            expiresAt: t0,
            paidAt: new Date(t0.getTime() + 1_000),
        });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "start",
            reason: "payment_late",
        });
        expect(await stateOf(order.id)).toBe("paid");
        expect(lateLines(order.id)).toEqual([expect.objectContaining({ level: "error" })]);
    });

    it("redeems a payment recorded exactly at expiry", async () => {
        const t0 = new Date(app.now.get().getTime() - 60_000);
        const { order, claim } = await seedPaid({ expiresAt: t0, paidAt: t0 });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body.status).toBe("paid");
        expect(lateLines(order.id)).toEqual([]);
    });

    it("refuses a redeem after the token expired", async () => {
        const { order, claim } = await seedPaid({
            state: "redeemed",
            redeemedAt: new Date(app.now.get().getTime() - 600_000),
            tokenExpiresAt: new Date(app.now.get().getTime() - 1_000),
        });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "start",
            reason: "token_expired",
        });
        expect(await stateOf(order.id)).toBe("redeemed");
    });

    it.each([
        ["refunding", "order_closed"],
        ["refunded", "order_closed"],
        ["manual", "order_closed"],
        ["expired", "order_expired"],
    ] as const)("refuses a claim holder of a %s order", async (state, reason) => {
        const { order, claim } = await seedPaid({ state });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toEqual({ status: "refused", orderId: order.id, kind: "start", reason });
        const stranger = await post(app, "/v1/orders", { ...terms(order), orderId: order.id });
        expect(stranger.body).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "start",
            reason,
        });
    });
});

describe("x402 payment from _meta", () => {
    it("settles an x402 payload from _meta without an orderId", async () => {
        const created = (await post(app, "/v1/orders", create())).body;
        const p = await signedPayment(withHints(created.paymentRequired.accepts[0]), app.payer);
        const r = await post(app, "/v1/orders", create({ payment: p }));
        expect(r.body).toMatchObject({
            status: "paid",
            orderId: created.orderId,
            payer: app.payer.address,
            paymentResponse: { success: true, payer: app.payer.address },
        });
        expect(r.body).not.toHaveProperty("claim");
        expect(await stateOf(created.orderId)).toBe("redeemed");
    });

    it("answers a retried _meta payment after paid with the identical token", async () => {
        const created = (await post(app, "/v1/orders", create())).body;
        const p = await signedPayment(withHints(created.paymentRequired.accepts[0]), app.payer);
        const sentBefore = app.rpc.calls.sendTransaction!;
        const first = await post(app, "/v1/orders", create({ payment: p, idempotencyKey: KEY }));
        const second = await post(app, "/v1/orders", create({ payment: p, idempotencyKey: KEY }));
        expect(first.body.status).toBe("paid");
        expect(second.body.status).toBe("paid");
        expect(second.body.orderToken).toBe(first.body.orderToken);
        expect(second.body.paymentResponse).toEqual(first.body.paymentResponse);
        expect(app.rpc.calls.sendTransaction! - sentBefore).toBe(1);
    });

    it.each([
        ["no idempotency key", {}],
        ["another idempotency key", { idempotencyKey: KEY + "x" }],
    ])("never hands the token to a settled payment replayed with %s", async (_n, over) => {
        const created = (await post(app, "/v1/orders", create())).body;
        const p = await signedPayment(withHints(created.paymentRequired.accepts[0]), app.payer);
        const first = await post(app, "/v1/orders", create({ payment: p, idempotencyKey: KEY }));
        expect(first.body.status).toBe("paid");
        const replay = await post(app, "/v1/orders", { ...create({ payment: p }), ...over });
        expect(replay.body).toEqual({
            status: "refused",
            orderId: created.orderId,
            kind: "start",
            reason: "paid_claim_required",
        });
    });

    it("never redeems a link-paid order for whoever replays its public transaction", async () => {
        const created = (await post(app, "/v1/orders", create())).body;
        const p = await signedPayment(withHints(created.paymentRequired.accepts[0]), app.payer);
        const paid = await get(app, `/o/${created.orderId}`, {
            "payment-signature": encodePaymentSignatureHeader(p),
        });
        expect(paid.status).toBe(200);
        const replay = await post(app, "/v1/orders", create({ payment: p, idempotencyKey: KEY }));
        expect(replay.body).toEqual({
            status: "refused",
            orderId: created.orderId,
            kind: "start",
            reason: "paid_claim_required",
        });
        expect(await stateOf(created.orderId)).toBe("paid");
        const owner = await post(app, "/v1/orders", {
            orderId: created.orderId,
            claim: created.claim,
        });
        expect(owner.body.status).toBe("paid");
    });

    it("does not authorize a different payment for a paid order", async () => {
        const created = (await post(app, "/v1/orders", create())).body;
        const req = withHints(created.paymentRequired.accepts[0]);
        await post(app, "/v1/orders", create({ payment: await signedPayment(req, app.payer) }));
        const other = await signedPayment(req, app.payer, { computeUnitPriceMicroLamports: 2n });
        const r = await post(app, "/v1/orders", create({ payment: other }));
        expect(r.body).toEqual({
            status: "refused",
            orderId: created.orderId,
            kind: "start",
            reason: "paid_claim_required",
        });
    });

    it("passes a payment refusal through with its reason", async () => {
        const created = (await post(app, "/v1/orders", create())).body;
        const p = await signedPayment(
            withHints({ ...created.paymentRequired.accepts[0], amount: "9999" }),
            app.payer,
        );
        const r = await post(app, "/v1/orders", create({ payment: p }));
        expect(r.body).toMatchObject({
            status: "refused",
            orderId: created.orderId,
            kind: "start",
            reason: "payment_invalid",
        });
        expect(await stateOf(created.orderId)).toBe("unpaid");
    });
});

describe("order minutes", () => {
    const WINDOW = "Bugnet sandbox 2 vCPU / 2 GiB, 60 min";

    async function withMinutes<T>(on: boolean, run: () => Promise<T>): Promise<T> {
        const flag = app.settings.router;
        const was = flag.minutes_claim;
        flag.minutes_claim = on;
        try {
            return await run();
        } finally {
            flag.minutes_claim = was;
        }
    }

    async function orderCount(): Promise<number> {
        const r = await app.pool.query<{ n: number }>("select count(*)::int as n from orders");
        return r.rows[0]!.n;
    }

    it("is off by default", () => {
        expect(app.settings.router.minutes_claim).toBe(false);
    });

    it.each([
        ["below 10", { minutes: 9 }],
        ["zero", { minutes: 0 }],
        ["negative", { minutes: -60 }],
        ["above 1440", { minutes: 1441 }],
        ["fractional", { minutes: 60.5 }],
        ["a string", { minutes: "60" }],
        ["null", { minutes: null }],
        [
            "on an extend",
            { kind: "extend", packageId: "ext-10m", handleSha256: HANDLE, minutes: 60 },
        ],
        [
            "on an allowance",
            {
                kind: "allowance",
                packageId: "x402-allowance",
                handleSha256: HANDLE,
                amountMicros: 1_003_000,
                allowanceMicros: 1_000_000,
                feeMicros: 3_000,
                minutes: 60,
            },
        ],
    ])("refuses minutes %s as bad_request", async (_n, over) => {
        for (const on of [true, false]) {
            const before = await orderCount();
            const r = await withMinutes(on, () =>
                post(app, "/v1/orders", { ...create(), ...over }),
            );
            expect(r.status).toBe(400);
            expect(r.body).toEqual({ status: "refused", reason: "bad_request" });
            expect(await orderCount()).toBe(before);
        }
    });

    it("refuses a start that names minutes while the switch is off, before any order", async () => {
        const before = await orderCount();
        const key = KEY + "minutes-off";
        const r = await post(app, "/v1/orders", create({ minutes: 60, idempotencyKey: key }));
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ status: "refused", reason: "minutes_not_enabled" });
        expect(await orderCount()).toBe(before);
        const replay = await post(app, "/v1/orders", create({ idempotencyKey: key }));
        expect(replay.body.status).toBe("payment_required");
    });

    it("refuses a paid retry that names minutes while the switch is off", async () => {
        const { order, claim } = await seedPaid({ minutes: 60 });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim, minutes: 60 });
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ status: "refused", reason: "minutes_not_enabled" });
        expect(await stateOf(order.id)).toBe("paid");
    });

    it("never signs a stored window while the switch is off, so the unredeemed refund runs", async () => {
        const { order, claim } = await seedPaid({ minutes: 60 });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.status).toBe(200);
        expect(r.body).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "start",
            reason: "minutes_not_enabled",
        });
        expect(await stateOf(order.id)).toBe("paid");
        const unpaid = await seed({ minutes: 60 });
        const ask = await post(app, "/v1/orders", {
            orderId: unpaid.order.id,
            claim: unpaid.claim,
        });
        expect(ask.body).toEqual({
            status: "refused",
            orderId: unpaid.order.id,
            kind: "start",
            reason: "minutes_not_enabled",
        });
    });

    it("refuses a payment for a stored window once the switch is off, and sends nothing", async () => {
        const created = (
            await withMinutes(true, () =>
                post(app, "/v1/orders", create({ minutes: 60, description: WINDOW })),
            )
        ).body;
        expect(created.status).toBe("payment_required");
        const p = await signedPayment(withHints(created.paymentRequired.accepts[0]), app.payer);
        const sentBefore = app.rpc.calls.sendTransaction ?? 0;
        const refusal = {
            status: "refused",
            orderId: created.orderId,
            kind: "start",
            reason: "minutes_not_enabled",
        };
        expect((await post(app, "/v1/orders", { payment: p })).body).toEqual(refusal);
        expect(
            (await post(app, "/v1/orders", { orderId: created.orderId, payment: p })).body,
        ).toEqual(refusal);
        expect(await stateOf(created.orderId)).toBe("unpaid");
        expect(app.rpc.calls.sendTransaction ?? 0).toBe(sentBefore);
    });

    it("echoes the window in the payment_required and paid answers", async () => {
        await withMinutes(true, async () => {
            const key = KEY + "minutes-echo";
            const created = await post(
                app,
                "/v1/orders",
                create({ minutes: 60, description: WINDOW, idempotencyKey: key }),
            );
            expect(created.body).toMatchObject({ status: "payment_required", minutes: 60 });
            expect(Object.keys(created.body).slice(5)).toEqual([
                "paymentRequired",
                "minutes",
                "expiresAt",
                "claim",
            ]);
            const replay = await post(
                app,
                "/v1/orders",
                create({ minutes: 60, description: WINDOW, idempotencyKey: key }),
            );
            expect(replay.body).toMatchObject({ status: "payment_required", minutes: 60 });
            const byClaim = await post(app, "/v1/orders", {
                orderId: created.body.orderId,
                claim: created.body.claim,
            });
            expect(byClaim.body).toMatchObject({ status: "payment_required", minutes: 60 });
            const { order, claim } = await seedPaid({ minutes: 90, amountMicros: 29_000 });
            const paid = await post(app, "/v1/orders", { orderId: order.id, claim });
            expect(paid.body).toMatchObject({ status: "paid", orderId: order.id, minutes: 90 });
        });
    });

    it("answers an order without minutes with no minutes field", async () => {
        for (const on of [false, true]) {
            const created = await withMinutes(on, () => post(app, "/v1/orders", create()));
            expect(Object.keys(created.body)).toEqual([
                "status",
                "orderId",
                "kind",
                "allowanceMicros",
                "payUrl",
                "paymentRequired",
                "expiresAt",
                "claim",
            ]);
            const { order, claim } = await seedPaid();
            const paid = await withMinutes(on, () =>
                post(app, "/v1/orders", { orderId: order.id, claim }),
            );
            expect(Object.keys(paid.body)).toEqual([
                "status",
                "orderId",
                "orderToken",
                "payer",
                "kind",
                "packageId",
                "amountMicros",
            ]);
        }
    });

    it.each([10, 60, 1440])("stores %i minutes on a start while the switch is on", async (m) => {
        const r = await withMinutes(true, () =>
            post(app, "/v1/orders", create({ minutes: m, description: WINDOW })),
        );
        expect(r.status).toBe(200);
        expect(r.body.status).toBe("payment_required");
        expect(await findOrder(app.pool, r.body.orderId)).toMatchObject({
            kind: "start",
            minutes: m,
            description: WINDOW,
        });
    });

    it("stores no minutes on an order that names none", async () => {
        for (const on of [true, false]) {
            const r = await withMinutes(on, () => post(app, "/v1/orders", create()));
            expect((await findOrder(app.pool, r.body.orderId))!.minutes).toBeNull();
        }
    });

    it("refuses the same key with other minutes as idempotency_conflict", async () => {
        await withMinutes(true, async () => {
            const key = KEY + "minutes-replay";
            const a = await post(app, "/v1/orders", create({ minutes: 60, idempotencyKey: key }));
            const same = await post(
                app,
                "/v1/orders",
                create({ minutes: 60, idempotencyKey: key }),
            );
            expect(same.body).toMatchObject({
                status: "payment_required",
                orderId: a.body.orderId,
            });
            const other = await post(
                app,
                "/v1/orders",
                create({ minutes: 30, idempotencyKey: key }),
            );
            expect(other.body).toEqual({
                status: "refused",
                orderId: a.body.orderId,
                kind: "start",
                reason: "idempotency_conflict",
            });
            const plain = await post(
                app,
                "/v1/orders",
                create({ idempotencyKey: KEY + "minutes-plain" }),
            );
            const windowed = await post(
                app,
                "/v1/orders",
                create({ minutes: 10, idempotencyKey: KEY + "minutes-plain" }),
            );
            expect(windowed.body).toEqual({
                status: "refused",
                orderId: plain.body.orderId,
                kind: "start",
                reason: "idempotency_conflict",
            });
        });
    });

    it("refuses a paid retry with other minutes as terms_mismatch", async () => {
        await withMinutes(true, async () => {
            const windowed = await seedPaid({ minutes: 60 });
            const plain = await seedPaid();
            for (const [seeded, minutes] of [
                [windowed, 30],
                [windowed, 10],
                [plain, 10],
            ] as const) {
                const r = await post(app, "/v1/orders", {
                    orderId: seeded.order.id,
                    claim: seeded.claim,
                    minutes,
                });
                expect(r.body).toEqual({
                    status: "refused",
                    orderId: seeded.order.id,
                    kind: "start",
                    reason: "terms_mismatch",
                });
                expect(await stateOf(seeded.order.id)).toBe("paid");
            }
        });
    });

    it("signs the stored minutes into the start token while the switch is on", async () => {
        await withMinutes(true, async () => {
            const { order, claim } = await seedPaid({ minutes: 60, amountMicros: 19_855 });
            const named = await post(app, "/v1/orders", { orderId: order.id, claim, minutes: 60 });
            expect(named.body).toMatchObject({ status: "paid", orderId: order.id });
            expect(tokenClaims(named.body.orderToken)).toEqual({
                order_id: order.id,
                kind: "start",
                package_id: "pkg-test",
                amount_micros: 19_855,
                expires_at: after(600_000).toISOString(),
                minutes: 60,
            });
            const unnamed = await post(app, "/v1/orders", { orderId: order.id, claim });
            expect(unnamed.body.orderToken).toBe(named.body.orderToken);
        });
    });

    it("signs a start without minutes byte for byte as before while the switch is on", async () => {
        const { order, claim } = await seedPaid();
        const off = await post(app, "/v1/orders", { orderId: order.id, claim });
        const on = await withMinutes(true, () =>
            post(app, "/v1/orders", { orderId: order.id, claim }),
        );
        expect(on.body.status).toBe("paid");
        expect(on.body.orderToken).toBe(off.body.orderToken);
        expect(Object.keys(tokenClaims(on.body.orderToken) as object)).toEqual([
            "order_id",
            "kind",
            "package_id",
            "amount_micros",
            "expires_at",
        ]);
    });
});

describe("payment_required expiresAt", () => {
    const deadline = () => new Date(START.getTime() + 15 * 60_000).toISOString();

    it("names the order's unpaid deadline on a create", async () => {
        const r = await post(app, "/v1/orders", create());
        expect(r.body.status).toBe("payment_required");
        expect(r.body.expiresAt).toBe(deadline());
        expect((await findOrder(app.pool, r.body.orderId))!.expiresAt.toISOString()).toBe(
            deadline(),
        );
        const status = await (await get(app, `/o/${r.body.orderId}/status`)).json();
        expect(status.expiresAt).toBe(r.body.expiresAt);
    });

    it("keeps the first deadline on a replay, a lookup and a redeem of the unpaid order", async () => {
        const key = KEY + "expires-replay";
        const first = await post(app, "/v1/orders", create({ idempotencyKey: key }));
        app.now.set(after(4 * 60_000));
        const replay = await post(app, "/v1/orders", create({ idempotencyKey: key }));
        const byClaim = await post(app, "/v1/orders", {
            orderId: first.body.orderId,
            claim: first.body.claim,
        });
        const byId = await post(app, "/v1/orders", { ...create(), orderId: first.body.orderId });
        const fresh = await post(app, "/v1/orders", create({ idempotencyKey: key + "-new" }));
        for (const r of [replay, byClaim, byId]) {
            expect(r.body).toMatchObject({
                status: "payment_required",
                orderId: first.body.orderId,
                expiresAt: deadline(),
            });
        }
        expect(fresh.body.expiresAt).toBe(after(15 * 60_000).toISOString());
        expect(fresh.body.expiresAt).not.toBe(deadline());
    });

    it("names an allowance order's own shorter deadline", async () => {
        const handle = newHandle();
        await seedAccount(app.pool, { handleSha256: handle });
        const { order, claim } = await seedAllowanceOrder(app.pool, {
            handleSha256: handle,
            state: "unpaid",
            createdAt: app.now.get(),
            expiresAt: after(300_000),
        });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toMatchObject({
            status: "payment_required",
            kind: "allowance",
            expiresAt: after(300_000).toISOString(),
        });
    });

    it("never adds it to a paid, settling or refused answer", async () => {
        const { order, claim } = await seedPaid();
        const paid = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(paid.body.status).toBe("paid");
        expect(paid.body).not.toHaveProperty("expiresAt");
        const settling = await seed({ state: "settling" });
        const s = await post(app, "/v1/orders", {
            orderId: settling.order.id,
            claim: settling.claim,
        });
        expect(s.body).toEqual({
            status: "refused",
            orderId: settling.order.id,
            kind: "start",
            reason: "settling",
        });
        const late = await seed({ expiresAt: after(-1) });
        const r = await post(app, "/v1/orders", { orderId: late.order.id, claim: late.claim });
        expect(r.body).toEqual({
            status: "refused",
            orderId: late.order.id,
            kind: "start",
            reason: "order_expired",
        });
    });
});

describe("refusals name the stored kind", () => {
    it("adds the stored kind after orderId on order_expired", async () => {
        const created = await post(app, "/v1/orders", create());
        app.now.set(after(15 * 60_000));
        const r = await post(app, "/v1/orders", {
            orderId: created.body.orderId,
            claim: created.body.claim,
        });
        expect(r.body).toEqual({
            status: "refused",
            reason: "order_expired",
            orderId: created.body.orderId,
            kind: "start",
        });
        expect(Object.keys(r.body)).toEqual(["status", "reason", "orderId", "kind"]);
        const allowance = await seedAllowanceOrder(app.pool, {
            handleSha256: newHandle(),
            state: "expired",
        });
        const a = await post(app, "/v1/orders", {
            orderId: allowance.order.id,
            claim: allowance.claim,
        });
        expect(a.body).toEqual({
            status: "refused",
            reason: "order_expired",
            orderId: allowance.order.id,
            kind: "allowance",
        });
    });

    it("adds it on order_closed", async () => {
        const { order, claim } = await seed({
            kind: "extend",
            packageId: "ext-10m",
            handleSha256: HANDLE,
            state: "refunded",
        });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toEqual({
            status: "refused",
            reason: "order_closed",
            orderId: order.id,
            kind: "extend",
        });
    });

    it("adds it on settling", async () => {
        const { order, claim } = await seed({ state: "settling" });
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toEqual({
            status: "refused",
            reason: "settling",
            orderId: order.id,
            kind: "start",
        });
    });

    it("adds it on terms_mismatch and paid_claim_required", async () => {
        const { order, claim } = await seedPaid({
            kind: "extend",
            packageId: "ext-10m",
            handleSha256: HANDLE,
        });
        const mismatch = await post(app, "/v1/orders", {
            orderId: order.id,
            claim,
            amountMicros: 10_001,
        });
        expect(mismatch.body).toEqual({
            status: "refused",
            reason: "terms_mismatch",
            orderId: order.id,
            kind: "extend",
        });
        const stranger = await post(app, "/v1/orders", { ...terms(order), orderId: order.id });
        expect(stranger.body).toEqual({
            status: "refused",
            reason: "paid_claim_required",
            orderId: order.id,
            kind: "extend",
        });
    });

    it("adds no kind when the request identifies no stored order", async () => {
        const unknown = newOrderId();
        expect((await post(app, "/v1/orders", { ...create(), orderId: unknown })).body).toEqual({
            status: "refused",
            reason: "order_unknown",
            orderId: unknown,
        });
        expect((await post(app, "/v1/orders", { ...create(), orderId: "ord_X" })).body).toEqual({
            status: "refused",
            reason: "order_unknown",
        });
        expect((await post(app, "/v1/orders", create({ minutes: 60 }))).body).toEqual({
            status: "refused",
            reason: "minutes_not_enabled",
        });
        const bad = await post(app, "/v1/orders", create({ amountMicros: 0 }));
        expect(JSON.stringify(bad.body)).toBe('{"status":"refused","reason":"bad_request"}');
    });
});

describe("abandonOrder", () => {
    it("records the hint without changing state", async () => {
        const { order } = await seedPaid({ state: "redeemed" });
        expect(await abandonOrder(app.pool, order.id, "denied", app.now.get())).toBe("recorded");
        expect(await findOrder(app.pool, order.id)).toMatchObject({
            state: "redeemed",
            abandonReason: "denied",
            abandonAt: app.now.get(),
        });
    });

    it("answers unknown for a missing or malformed id", async () => {
        expect(await abandonOrder(app.pool, newOrderId(), "denied", app.now.get())).toBe("unknown");
        expect(await abandonOrder(app.pool, "ord_X", "denied", app.now.get())).toBe("unknown");
    });

    it("ignores an allowance order", async () => {
        const { order } = await seedAllowanceOrder(app.pool, {
            handleSha256: newHandle(),
            state: "redeemed",
        });
        expect(await abandonOrder(app.pool, order.id, "denied", app.now.get())).toBe("ignored");
        expect(await findOrder(app.pool, order.id)).toMatchObject({
            abandonAt: null,
            abandonReason: null,
        });
    });
});

describe("x402 orders", () => {
    const randomHandle = () => randomBytes(32).toString("hex");

    function topUp(handleSha256: string, over: Partial<OrderRequest> = {}): OrderRequest {
        return {
            kind: "allowance",
            packageId: "x402-allowance",
            handleSha256,
            amountMicros: 1_003_000,
            allowanceMicros: 1_000_000,
            feeMicros: 3_000,
            description: "ignored: Payments writes it",
            ...over,
        };
    }

    async function account(over: Parameters<typeof seedAccount>[1] = {}) {
        const handleSha256 = randomHandle();
        const a = await seedAccount(app.pool, { handleSha256, ...over });
        return { ...a, handleSha256 };
    }

    async function orderCount(): Promise<number> {
        return (await app.pool.query("select count(*)::int as n from orders")).rows[0].n;
    }

    beforeEach(async () => {
        await app.pool.query("update x402_pool set unpaid_micros = 0 where id = 1");
    });

    it("stores each row of the 7.2 table", async () => {
        const plain = await post(app, "/v1/orders", create());
        expect(await findOrder(app.pool, plain.body.orderId)).toMatchObject({
            payInto: "cold",
            allowanceMicros: 0,
            feeMicros: 0,
            x402Setup: null,
        });
        const hotStart = await post(
            app,
            "/v1/orders",
            create({ amountMicros: 1_013_000, allowanceMicros: 1_000_000, feeMicros: 3_000 }),
        );
        expect(hotStart.body.status).toBe("payment_required");
        expect(await findOrder(app.pool, hotStart.body.orderId)).toMatchObject({
            kind: "start",
            payInto: "allowance",
            amountMicros: 1_013_000,
            allowanceMicros: 1_000_000,
            feeMicros: 3_000,
            x402Setup: { services: [], disable: [], spendPerMinuteMicros: null },
        });
        const h = await account();
        const due = await post(app, "/v1/orders", topUp(h.handleSha256));
        expect(due.body).toMatchObject({
            status: "payment_required",
            kind: "allowance",
            allowanceMicros: 1_000_000,
        });
        expect(await findOrder(app.pool, due.body.orderId)).toMatchObject({
            kind: "allowance",
            payInto: "allowance",
            handleSha256: h.handleSha256,
            amountMicros: 1_003_000,
            allowanceMicros: 1_000_000,
            feeMicros: 3_000,
        });
        const paid = await account();
        await seedFunding(app.pool, { accountId: paid.id, orderId: paid.id });
        const noFee = await post(
            app,
            "/v1/orders",
            topUp(paid.handleSha256, { amountMicros: 1_000_000, feeMicros: 0 }),
        );
        expect(noFee.body.status).toBe("payment_required");
        expect(await findOrder(app.pool, noFee.body.orderId)).toMatchObject({
            payInto: "allowance",
            amountMicros: 1_000_000,
            allowanceMicros: 1_000_000,
            feeMicros: 0,
        });
        const extend = await post(
            app,
            "/v1/orders",
            create({ kind: "extend", handleSha256: h.handleSha256 }),
        );
        expect(await findOrder(app.pool, extend.body.orderId)).toMatchObject({
            payInto: "cold",
            allowanceMicros: 0,
            feeMicros: 0,
        });
    });

    it("skips every check for orders without allowance money", async () => {
        const off = await testApp({ x402: { enabled: false } });
        try {
            const r = await post(off, "/v1/orders", create());
            expect(r.body.status).toBe("payment_required");
            const h = await seedAccount(off.pool, { handleSha256: randomHandle() });
            const t = await post(off, "/v1/orders", topUp(h.handleSha256!));
            expect(t.status).toBe(200);
            expect(t.body).toEqual({ status: "refused", reason: "x402_disabled" });
        } finally {
            await off.close();
        }
    });

    it("answers a refusal with nothing created and the pool untouched", async () => {
        const h = await account();
        const before = await orderCount();
        const r = await post(
            app,
            "/v1/orders",
            topUp(h.handleSha256, { feeMicros: 0, amountMicros: 1_000_000 }),
        );
        expect(r.body).toEqual({ status: "refused", reason: "fee_mismatch" });
        expect(await orderCount()).toBe(before);
        expect(await readPool(app.pool)).toEqual({ committedMicros: 0, unpaidMicros: 0 });
    });

    it("reserves the pool for the allowance of a created order", async () => {
        const h = await account();
        const r = await post(app, "/v1/orders", topUp(h.handleSha256));
        expect(r.body.status).toBe("payment_required");
        expect(await readPool(app.pool)).toEqual({ committedMicros: 0, unpaidMicros: 1_000_000 });
    });

    it("reserves the pool under concurrent creates", async () => {
        const tight = await testApp({ x402: { pool_unpaid_max_micros: 5_000_000 } });
        try {
            const h = await seedAccount(tight.pool, { handleSha256: "77".repeat(32) });
            const r = await Promise.all(
                [1, 2].map(() =>
                    post(
                        tight,
                        "/v1/orders",
                        topUp(h.handleSha256!, {
                            allowanceMicros: 3_000_000,
                            amountMicros: 3_003_000,
                        }),
                    ),
                ),
            );
            expect(
                r.map((x) => (x.body.status === "refused" ? x.body.reason : x.body.status)).sort(),
            ).toEqual(["allowance_pool_full", "payment_required"]);
            expect(await readPool(tight.pool)).toEqual({
                committedMicros: 0,
                unpaidMicros: 3_000_000,
            });
        } finally {
            await tight.close();
        }
    });

    it("refuses a full pool and creates nothing", async () => {
        const h = await account();
        await app.pool.query("update x402_pool set unpaid_micros = 9_500_000 where id = 1");
        const before = await orderCount();
        const r = await post(app, "/v1/orders", topUp(h.handleSha256));
        expect(r.body).toEqual({ status: "refused", reason: "allowance_pool_full" });
        expect(await orderCount()).toBe(before);
        expect(await readPool(app.pool)).toEqual({ committedMicros: 0, unpaidMicros: 9_500_000 });
    });

    it("names the hot wallet as payTo in an allowance order's challenge", async () => {
        const h = await account();
        const r = await post(app, "/v1/orders", topUp(h.handleSha256));
        expect(r.body.paymentRequired.accepts[0].payTo).toBe(app.allowance.address);
    });

    it("expires an unpaid allowance order after 5 minutes", async () => {
        const h = await account();
        const r = await post(app, "/v1/orders", topUp(h.handleSha256));
        expect((await findOrder(app.pool, r.body.orderId))!.expiresAt).toEqual(
            new Date(START.getTime() + 300_000),
        );
    });

    it("writes the description from the pins and ignores the request's", async () => {
        const h = await account();
        const r = await post(
            app,
            "/v1/orders",
            topUp(h.handleSha256, { description: "mine", x402: { services: [agentPin()] } }),
        );
        const text =
            "Bugnet x402 $1.00 + $0.003 fee: agent402.tools/v1/auto/ up to $0.01 pays 4vJ9...kLKi";
        expect((await findOrder(app.pool, r.body.orderId))!.description).toBe(text);
        expect(r.body.paymentRequired.resource.description).toBe(text);
    });

    it("stores Payments' listed and paid_path, whatever the gateway sent", async () => {
        const h = await account();
        const r = await post(
            app,
            "/v1/orders",
            topUp(h.handleSha256, { x402: { services: [agentPin({ listed: "unlisted" })] } }),
        );
        const stored = (await findOrder(app.pool, r.body.orderId))!;
        expect(stored.x402Setup!.services[0]).toMatchObject({
            listed: "unlisted",
            paidPath: "/v1/auto/chat/completions",
            newPin: true,
        });
    });

    it("keeps held services' listed and paid_path for a re-pin with the same payee", async () => {
        const h = await account();
        await seedService(app.pool, {
            accountId: h.id,
            listed: "unlisted",
            paidPath: "/v1/auto/chat/completions",
        });
        const r = await post(
            app,
            "/v1/orders",
            topUp(h.handleSha256, { x402: { services: [agentPin({ maxPriceMicros: 20_000 })] } }),
        );
        const stored = (await findOrder(app.pool, r.body.orderId))!;
        expect(stored.x402Setup!.services[0]).toMatchObject({
            maxPriceMicros: 20_000,
            listed: "unlisted",
            paidPath: "/v1/auto/chat/completions",
            newPin: false,
        });
        expect(stored.description).toBe("Bugnet x402 $1.00 + $0.003 fee");
    });

    it("keeps probe.accepted unchanged through the schema", async () => {
        const h = await account();
        const base = agentPin();
        const accepted = { ...(base.probe.accepted as object), future: [1, "x", { y: null }] };
        const r = await post(
            app,
            "/v1/orders",
            topUp(h.handleSha256, {
                x402: { services: [{ ...base, probe: { ...base.probe, accepted } }] },
            }),
        );
        expect(r.body.status).toBe("payment_required");
        const stored = (await findOrder(app.pool, r.body.orderId))!;
        expect(stored.x402Setup!.services[0]!.probe.accepted).toEqual(accepted);
    });

    it("answers pin_refused with the service and the reason", async () => {
        const h = await account();
        const pin = agentPin({ probe: { at: "x", status: 200, accepted: null } });
        const r = await post(
            app,
            "/v1/orders",
            topUp(h.handleSha256, { x402: { services: [pin] } }),
        );
        expect(r.status).toBe(200);
        expect(r.body).toEqual({
            status: "refused",
            reason: "pin_refused",
            serviceId: pin.serviceId,
            pinReason: "no_402",
        });
    });

    it("replays a key hit and refuses the same key with another allowance", async () => {
        const h = await account();
        const body = topUp(h.handleSha256, { idempotencyKey: KEY });
        const first = await post(app, "/v1/orders", body);
        const again = await post(app, "/v1/orders", body);
        expect(again.body.orderId).toBe(first.body.orderId);
        const other = await post(app, "/v1/orders", {
            ...body,
            allowanceMicros: 500_000,
            amountMicros: 503_000,
        });
        expect(other.body).toMatchObject({
            status: "refused",
            reason: "idempotency_conflict",
            orderId: first.body.orderId,
        });
        const pinned = await post(app, "/v1/orders", {
            ...body,
            x402: { services: [agentPin()] },
        });
        expect(pinned.body).toMatchObject({ status: "refused", reason: "idempotency_conflict" });
    });

    it("refuses a start retry that changes only the allowance as terms_mismatch", async () => {
        const first = await post(
            app,
            "/v1/orders",
            create({ amountMicros: 1_013_000, allowanceMicros: 1_000_000, feeMicros: 3_000 }),
        );
        expect(first.body.status).toBe("payment_required");
        const r = await post(app, "/v1/orders", {
            orderId: first.body.orderId,
            claim: first.body.claim,
            allowanceMicros: 500_000,
        });
        expect(r.body).toEqual({
            status: "refused",
            orderId: first.body.orderId,
            kind: "start",
            reason: "terms_mismatch",
        });
    });

    it.each([
        ["an allowance order without a handle", { handleSha256: undefined }],
        ["a start order with allowance and a handle", { kind: "start", packageId: "cpu-small" }],
        ["an amount that is not allowance plus fee", { amountMicros: 1_003_001 }],
        ["another package id", { packageId: "pkg-test" }],
        ["a zero allowance", { allowanceMicros: 0, feeMicros: 0, amountMicros: 0 }],
        [
            "a fee without an allowance",
            { kind: "start", handleSha256: undefined, allowanceMicros: 0 },
        ],
        ["a fractional allowance", { allowanceMicros: 1.5 }],
        ["a negative fee", { feeMicros: -1 }],
        [
            "pins on a zero allowance",
            {
                kind: "start",
                handleSha256: undefined,
                allowanceMicros: 0,
                feeMicros: 0,
                amountMicros: 10_000,
                x402: { disable: [] },
            },
        ],
        ["an unknown x402 member", { x402: { extra: 1 } }],
        ["an unknown pin member", { x402: { services: [{ ...agentPin(), extra: 1 }] } }],
        ["a pin with a bad service id", { x402: { services: [agentPin({ serviceId: "xs_x" })] } }],
        ["a pin with a zero price", { x402: { services: [agentPin({ maxPriceMicros: 0 })] } }],
        ["a pin prefix without a slash", { x402: { services: [agentPin({ prefix: "v1" })] } }],
        [
            "a pin without probe.accepted",
            { x402: { services: [{ ...agentPin(), probe: { at: "x", status: 402 } }] } },
        ],
        ["a pin url that does not parse", { x402: { services: [agentPin({ url: "not a url" })] } }],
        [
            "a pin url that is not http or https",
            { x402: { services: [agentPin({ url: "ftp://agent402.tools/v1/auto/run" })] } },
        ],
        [
            "a pin url on another host",
            { x402: { services: [agentPin({ url: "https://other.example/v1/auto/run" })] } },
        ],
        ["a duplicate pin", { x402: { services: [agentPin(), agentPin()] } }],
        ["a disable entry that is no service id", { x402: { disable: ["nope"] } }],
        ["a zero minute limit", { x402: { spendPerMinuteMicros: 0 } }],
        ["65 disable entries", { x402: { disable: Array(65).fill("xs_aaaaaaaaaaaaaaaa") } }],
    ])("refuses %s as bad_request", async (_n, over) => {
        const h = await account();
        const body = { ...topUp(h.handleSha256), ...over };
        const r = await post(app, "/v1/orders", body);
        expect(r.status).toBe(400);
        expect(r.body).toEqual({ status: "refused", reason: "bad_request" });
    });

    it("refuses allowance fields on an extend and a start above its amount", async () => {
        const h = await account();
        const extend = await post(app, "/v1/orders", {
            ...create({ kind: "extend", handleSha256: h.handleSha256 }),
            allowanceMicros: 1,
        });
        expect(extend.status).toBe(400);
        expect(extend.body).toEqual({ status: "refused", reason: "bad_request" });
        const start = await post(
            app,
            "/v1/orders",
            create({ amountMicros: 1_000_000, allowanceMicros: 1_000_000, feeMicros: 3_000 }),
        );
        expect(start.body).toEqual({ status: "refused", reason: "bad_request" });
    });
});

describe("x402 settle gate on the paid retry", () => {
    it("gates a paid retry of POST /v1/orders too", async () => {
        const handleSha256 = randomBytes(32).toString("hex");
        await seedAccount(app.pool, { handleSha256 });
        const terms = {
            kind: "allowance",
            packageId: "x402-allowance",
            handleSha256,
            amountMicros: 1_003_000,
            allowanceMicros: 1_000_000,
            feeMicros: 3_000,
            description: "ignored: Payments writes it",
        };
        const created = await post(app, "/v1/orders", terms);
        expect(created.body.status).toBe("payment_required");
        const p = await signedPayment(
            withHints(created.body.paymentRequired.accepts[0]),
            app.payer,
        );
        await setControls(app.pool, { paused: true }, "test", app.now.get());
        try {
            const r = await post(app, "/v1/orders", { ...terms, payment: p });
            expect(r.body).toEqual({
                status: "refused",
                reason: "x402_paused",
                orderId: created.body.orderId,
                kind: "allowance",
                retryAfterSeconds: 30,
                charged: false,
            });
            expect(await stateOf(created.body.orderId)).toBe("unpaid");
        } finally {
            await setControls(app.pool, { paused: false }, "test", app.now.get());
        }
    });
});

describe("x402 orders at the paid transaction", () => {
    const randomHandle = () => randomBytes(32).toString("hex");

    function topUp(handleSha256: string, over: Partial<OrderRequest> = {}): OrderRequest {
        return {
            kind: "allowance",
            packageId: "x402-allowance",
            handleSha256,
            amountMicros: 1_003_000,
            allowanceMicros: 1_000_000,
            feeMicros: 3_000,
            description: "ignored: Payments writes it",
            ...over,
        };
    }

    type Created = Awaited<ReturnType<typeof post>>["body"];

    async function payLink(created: Created, terms: OrderRequest) {
        const p = await signedPayment(withHints(created.paymentRequired.accepts[0]), app.payer);
        // The allowance order answer is Task 26's, so the stored state is what proves the payment
        await post(app, "/v1/orders", { ...terms, payment: p });
        expect(await stateOf(created.orderId)).toBe("redeemed");
    }

    async function fundings(handle: string) {
        const res = await app.pool.query(
            `select f.order_id as "orderId", f.allowance_micros::int as "allowanceMicros",
                f.fee_credited_micros::int as "credit", f.voided_at as "voidedAt"
             from x402_fundings f join x402_accounts a on a.id = f.account_id
             where a.handle_sha256 = $1 order by f.allowance_micros`,
            [handle],
        );
        return res.rows;
    }

    async function refundRow(orderId: string) {
        const res = await app.pool.query(
            `select kind, reason, amount_micros::int as "amountMicros",
                from_wallet as "fromWallet" from refunds where order_id = $1`,
            [orderId],
        );
        return res.rows[0];
    }

    beforeEach(async () => {
        await app.pool.query(
            "update x402_pool set unpaid_micros = 0, committed_micros = 0 where id = 1",
        );
    });

    it("credits the fee on two first orders", async () => {
        const h = await seedAccount(app.pool, { handleSha256: randomHandle() });
        const handle = h.handleSha256!;
        const a = await post(app, "/v1/orders", topUp(handle));
        const b = await post(app, "/v1/orders", topUp(handle));
        await payLink(a.body, topUp(handle));
        await payLink(b.body, topUp(handle));
        expect(await fundings(handle)).toEqual([
            expect.objectContaining({ allowanceMicros: 1_000_000, credit: 0 }),
            expect.objectContaining({ allowanceMicros: 1_003_000, credit: 3_000 }),
        ]);
    });

    it("refunds the second of two unpaid $3 top-ups x402_ceiling", async () => {
        const h = await seedAccount(app.pool, { handleSha256: randomHandle() });
        const handle = h.handleSha256!;
        const terms = topUp(handle, { allowanceMicros: 3_000_000, amountMicros: 3_003_000 });
        const a = await post(app, "/v1/orders", terms);
        const b = await post(app, "/v1/orders", terms);
        await payLink(a.body, terms);
        const second = await signedPayment(withHints(b.body.paymentRequired.accepts[0]), app.payer);
        await post(app, "/v1/orders", { ...terms, payment: second });
        expect(await findOrder(app.pool, b.body.orderId)).toMatchObject({
            state: "refunding",
            x402Refusal: "allowance_ceiling",
        });
        expect(await refundRow(b.body.orderId)).toEqual({
            kind: "full",
            reason: "x402_ceiling",
            amountMicros: 3_003_000,
            fromWallet: "allowance",
        });
        expect(await fundings(handle)).toEqual([
            expect.objectContaining({
                orderId: a.body.orderId,
                allowanceMicros: 3_000_000,
                voidedAt: null,
            }),
        ]);
    });

    it("never moves the pool below zero", async () => {
        const h = await seedAccount(app.pool, { handleSha256: randomHandle() });
        const handle = h.handleSha256!;
        const terms = topUp(handle);
        const a = await post(app, "/v1/orders", terms);
        expect(await readPool(app.pool)).toEqual({ committedMicros: 0, unpaidMicros: 1_000_000 });
        await payLink(a.body, terms);
        expect(await readPool(app.pool)).toEqual({
            committedMicros: 1_000_000,
            unpaidMicros: 0,
        });
        const noFee = { ...terms, feeMicros: 0, amountMicros: 1_000_000 };
        const b = await post(app, "/v1/orders", noFee);
        await app.pool.query("update x402_accounts set state = 'closing' where id = $1", [h.id]);
        const p = await signedPayment(withHints(b.body.paymentRequired.accepts[0]), app.payer);
        await post(app, "/v1/orders", { ...noFee, payment: p });
        expect(await stateOf(b.body.orderId)).toBe("refunding");
        expect(await readPool(app.pool)).toEqual({
            committedMicros: 1_000_000,
            unpaidMicros: 0,
        });
    });
});

const KEY2 = "toolu_x402ABCDEFGHIJKLMNOPQR";
const newHandle = () => randomBytes(32).toString("hex");
const PIN: X402ServicePin = {
    serviceId: "xs_w5a4htopmpzmmhos",
    method: "POST",
    host: "agent402.tools",
    prefix: "/v1/auto/",
    url: "https://agent402.tools/v1/auto/chat/completions",
    maxPriceMicros: 10_000,
    payTo: TEST_PAYTO,
    listed: "indexed",
    pinnedFrom: "probe",
    probe: { at: "2030-01-01T00:00:00.000Z", status: 402, accepted: { amount: "10000" } },
};
async function firstUseOf(payer: string, orderId: string) {
    await app.pool.query(
        `insert into x402_payers (payer, first_order_id) values ($1, $2)
         on conflict (payer) do update set first_order_id = excluded.first_order_id`,
        [payer, orderId],
    );
}
// A paid allowance order whose funding exists, as onOrderPaid leaves it
async function fundedAllowance(over: Partial<OrderRow> = {}) {
    const handle = newHandle();
    const account = await seedAccount(app.pool, { handleSha256: handle, fundedMicros: 0 });
    const { order, claim } = await seedAllowanceOrder(app.pool, {
        handleSha256: handle,
        state: "redeemed",
        payer: app.payer.address,
        paidAt: app.now.get(),
        createdAt: app.now.get(),
        expiresAt: after(300_000),
        ...over,
    });
    const payment = await seedPayment(app.pool, order.id, {
        status: "confirmed",
        payer: app.payer.address,
    });
    await seedFunding(app.pool, {
        accountId: account.id,
        orderId: order.id,
        allowanceMicros: 1_000_000,
        payer: app.payer.address,
    });
    await firstUseOf(app.payer.address, order.id);
    return { account, order, claim, payment };
}

describe("x402 answers", () => {
    it("an allowance order in redeemed answers the paid variant", async () => {
        const { order, claim, payment } = await fundedAllowance();
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.status).toBe(200);
        expect(Object.keys(r.body).sort()).toEqual([
            "allowanceMicros",
            "amountMicros",
            "firstUse",
            "handleSha256",
            "kind",
            "orderId",
            "payer",
            "paymentResponse",
            "status",
            "x402",
        ]);
        expect(r.body).toMatchObject({
            status: "paid",
            orderId: order.id,
            kind: "allowance",
            handleSha256: order.handleSha256,
            payer: app.payer.address,
            amountMicros: 1_003_000,
            allowanceMicros: 1_000_000,
            firstUse: true,
            x402: { state: "open", fundedMicros: 1_000_000, allowanceRoomMicros: 4_000_000 },
        });
        expect(r.body.paymentResponse).toEqual({
            success: true,
            transaction: payment.txSignature,
            network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
            payer: app.payer.address,
        });
    });
    it("every retry gets the first answer", async () => {
        const { order, claim } = await fundedAllowance();
        const bodies = [];
        for (let i = 0; i < 3; i++)
            bodies.push((await post(app, "/v1/orders", { orderId: order.id, claim })).body);
        expect(bodies[2].firstUse).toBe(true);
        expect(bodies[1]).toEqual(bodies[0]);
        expect(bodies[2]).toEqual(bodies[0]);
    });
    it("a start with x402 adds allowanceMicros, firstUse and x402", async () => {
        const { order, claim } = await seedPaid({
            payInto: "allowance",
            amountMicros: 1_013_000,
            allowanceMicros: 1_000_000,
            feeMicros: 3_000,
            payer: app.payer.address,
        });
        await seedPayment(app.pool, order.id, { status: "confirmed", payer: app.payer.address });
        await seedAccount(app.pool, { id: order.id, handleSha256: null, fundedMicros: 0 });
        await seedFunding(app.pool, {
            accountId: order.id,
            orderId: order.id,
            allowanceMicros: 1_000_000,
            payer: app.payer.address,
        });
        await firstUseOf(app.payer.address, order.id);
        const r = await post(app, "/v1/orders", { orderId: order.id, claim });
        expect(r.body).toMatchObject({
            status: "paid",
            kind: "start",
            allowanceMicros: 1_000_000,
            firstUse: true,
            x402: { state: "open", fundedMicros: 1_000_000 },
        });
        expect(tokenClaims(r.body.orderToken)).toMatchObject({ allowance_micros: 1_000_000 });
    });
    it("a start without x402 and an extend carry neither", async () => {
        for (const over of [
            {},
            { kind: "extend" as const, packageId: "ext-10m", handleSha256: HANDLE },
        ]) {
            const { order, claim } = await seedPaid(over);
            const r = await post(app, "/v1/orders", { orderId: order.id, claim });
            expect(r.body.status).toBe("paid");
            for (const k of ["allowanceMicros", "firstUse", "x402"])
                expect(r.body).not.toHaveProperty(k);
        }
    });
    it("a refused funding answers refused with refundPending true until confirmed", async () => {
        const { order, claim } = await seedAllowanceOrder(app.pool, {
            handleSha256: newHandle(),
            state: "refunding",
            x402Refusal: "allowance_ceiling",
            payer: app.payer.address,
            createdAt: app.now.get(),
            expiresAt: after(300_000),
        });
        await seedPayment(app.pool, order.id, { status: "confirmed", payer: app.payer.address });
        await app.pool.query(
            `insert into refunds (order_id, kind, reason, amount_micros, destination, payer, state, from_wallet)
             values ($1, 'full', 'x402_ceiling', 1003000, 'source-test', $2, 'pending', 'allowance')`,
            [order.id, app.payer.address],
        );
        const ask = async () => (await post(app, "/v1/orders", { orderId: order.id, claim })).body;
        expect(await ask()).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "allowance",
            reason: "allowance_ceiling",
            refundPending: true,
        });
        await app.pool.query("update refunds set state = 'confirmed' where order_id = $1", [
            order.id,
        ]);
        await app.pool.query("update orders set state = 'refunded' where id = $1", [order.id]);
        expect(await ask()).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "allowance",
            reason: "allowance_ceiling",
            refundPending: false,
        });
    });
    it("closedAnswer waits for the whole group", async () => {
        const { order, claim } = await seedAllowanceOrder(app.pool, {
            handleSha256: newHandle(),
            state: "manual",
            manualReason: "refund_destination_invalid",
            x402Refusal: "allowance_ceiling",
            payer: app.payer.address,
            createdAt: app.now.get(),
            expiresAt: after(300_000),
            amountMicros: 50_000,
            allowanceMicros: 47_000,
            feeMicros: 3_000,
        });
        await seedSharedPayment(app.pool, order.id);
        for (const [part, amount, state] of [
            [0, 30_000, "confirmed"],
            [1, 20_000, "manual"],
        ] as const) {
            await app.pool.query(
                `insert into refunds (order_id, kind, part, reason, amount_micros, destination,
                    payer, state, from_wallet)
                 values ($1, 'full', $2, 'x402_ceiling', $3, $4, $5, $6, 'allowance')`,
                [order.id, part, amount, `Src${"AB"[part]}`, `Own${"AB"[part]}`, state],
            );
        }
        const ask = async () => (await post(app, "/v1/orders", { orderId: order.id, claim })).body;
        expect(await ask()).toMatchObject({ reason: "allowance_ceiling", refundPending: true });
        await app.pool.query(
            "update refunds set state = 'confirmed' where order_id = $1 and part = 1",
            [order.id],
        );
        expect(await ask()).toMatchObject({ reason: "allowance_ceiling", refundPending: false });
    });
    it("a settle refusal answers charged false", async () => {
        const { order, claim } = await seedAllowanceOrder(app.pool, {
            handleSha256: newHandle(),
            state: "unpaid",
            createdAt: app.now.get(),
            expiresAt: after(300_000),
        });
        const pr = (await post(app, "/v1/orders", { orderId: order.id, claim })).body;
        const p = await signedPayment(withHints(pr.paymentRequired.accepts[0]), app.payer);
        await setControls(app.pool, { paused: true }, "test", app.now.get());
        try {
            const r = await post(app, "/v1/orders", { orderId: order.id, claim, payment: p });
            expect(r.body).toEqual({
                status: "refused",
                orderId: order.id,
                kind: "allowance",
                reason: "x402_paused",
                retryAfterSeconds: 30,
                charged: false,
            });
            expect(await stateOf(order.id)).toBe("unpaid");
        } finally {
            await setControls(app.pool, { paused: false }, null, app.now.get());
        }
    });
    it("a paid retry with a re-probed pin is not terms_mismatch", async () => {
        const stored: StoredX402Setup = {
            services: [{ ...PIN, paidPath: null, newPin: true }],
            disable: [],
            spendPerMinuteMicros: null,
        };
        const { order, claim } = await fundedAllowance({ x402Setup: stored, idempotencyKey: KEY2 });
        const sent = {
            kind: "allowance",
            packageId: "x402-allowance",
            handleSha256: order.handleSha256,
            amountMicros: 1_003_000,
            allowanceMicros: 1_000_000,
            feeMicros: 3_000,
            description: "ignored",
        };
        const reprobed = {
            ...PIN,
            listed: "unlisted",
            pinnedFrom: "index",
            probe: { at: "2030-01-01T00:04:00.000Z", status: 402, accepted: null },
        };
        const repriced = { ...PIN, maxPriceMicros: 20_000 };
        const retry = (pin: object, how: object) =>
            post(app, "/v1/orders", { ...sent, x402: { services: [pin] }, ...how });
        expect((await retry(reprobed, { orderId: order.id, claim })).body.status).toBe("paid");
        expect((await retry(repriced, { orderId: order.id, claim })).body).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "allowance",
            reason: "terms_mismatch",
        });
        expect((await retry(repriced, { idempotencyKey: KEY2 })).body).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "allowance",
            reason: "idempotency_conflict",
        });
        expect((await retry(reprobed, { idempotencyKey: KEY2 })).body).toEqual({
            status: "refused",
            orderId: order.id,
            kind: "allowance",
            reason: "paid_claim_required",
        });
    });
    it("a payment alone finds its order by memo and skips the terms", async () => {
        const handle = newHandle();
        await seedAccount(app.pool, { handleSha256: handle });
        const { order, claim } = await seedAllowanceOrder(app.pool, {
            handleSha256: handle,
            state: "unpaid",
            createdAt: app.now.get(),
            expiresAt: after(300_000),
        });
        await app.pool.query("update x402_pool set unpaid_micros = unpaid_micros + 1000000");
        const pr = (await post(app, "/v1/orders", { orderId: order.id, claim })).body;
        const p = await signedPayment(withHints(pr.paymentRequired.accepts[0]), app.payer);
        const r = await post(app, "/v1/orders", { payment: p });
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({
            status: "paid",
            orderId: order.id,
            kind: "allowance",
            allowanceMicros: 1_000_000,
        });
        expect(await stateOf(order.id)).toBe("redeemed");
        const cold = (await post(app, "/v1/orders", create())).body;
        const q = await signedPayment(withHints(cold.paymentRequired.accepts[0]), app.payer);
        expect((await post(app, "/v1/orders", { payment: q })).body).toMatchObject({
            status: "paid",
            orderId: cold.orderId,
        });
    });
});

describe("deposit-aware expiry", () => {
    const keys = new DepositKeys(new Map([[1, Buffer.alloc(32, 7)]]), 1);
    const MIN = 60_000;

    // An unpaid order whose deposit exists, optionally holding an on-time transfer
    async function withDeposit(o: { micros?: number; decided?: boolean; settled?: boolean } = {}) {
        const key = KEY + randomBytes(4).toString("hex");
        const created = await post(app, "/v1/orders", create({ idempotencyKey: key }));
        const order = (await findOrder(app.pool, created.body.orderId))!;
        await ensureDeposit(app.pool, keys, order, app.now.get());
        if (o.micros !== undefined) {
            const c = await app.pool.connect();
            try {
                await insertTransfers(c, order.id, [
                    {
                        orderId: order.id,
                        signature: getBase58Decoder().decode(randomBytes(64)),
                        slot: 100n,
                        seq: 0,
                        blockTime: after(5 * MIN),
                        seenAt: after(5 * MIN),
                        amountMicros: o.micros,
                        sourceTokenAccount: "SourceAta",
                        sourceOwner: "SourceOwner",
                        sourceBalanceMicros: 1_000_000n,
                    },
                ]);
            } finally {
                c.release();
            }
        }
        if (o.decided === true) {
            await app.pool.query(
                `update deposits set checked_at = $2, checked_slot = 500, expiry_min_slot = 400
                 where order_id = $1`,
                [order.id, after(20 * MIN)],
            );
        }
        if (o.settled === true) {
            await app.pool.query("update deposits set settled_at = $2 where order_id = $1", [
                order.id,
                after(9 * MIN),
            ]);
        }
        return { orderId: order.id, claim: created.body.claim as string, key };
    }
    // By claim (authorized), then by replaying the create (unauthorized)
    const ask = async (o: { orderId: string; claim: string; key: string }) => [
        (await post(app, "/v1/orders", { orderId: o.orderId, claim: o.claim })).body.reason,
        (await post(app, "/v1/orders", create({ idempotencyKey: o.key }))).body.reason,
    ];

    it("lapsed is deposit-aware, with three branches", async () => {
        // Decided, so only its on-time money keeps it settling
        const paidOnTime = await withDeposit({ micros: 30_000, decided: true });
        const empty = await withDeposit();
        const decidedEmpty = await withDeposit({ decided: true });
        const noDeposit = await post(app, "/v1/orders", create({ idempotencyKey: KEY + "nodep" }));
        const plain = {
            orderId: noDeposit.body.orderId as string,
            claim: noDeposit.body.claim as string,
            key: KEY + "nodep",
        };

        app.now.set(after(5 * MIN));
        const before = await post(app, "/v1/orders", {
            orderId: empty.orderId,
            claim: empty.claim,
        });
        expect(before.body.status).toBe("payment_required");
        const replay = await post(app, "/v1/orders", create({ idempotencyKey: empty.key }));
        expect(replay.body.status).toBe("payment_required");

        app.now.set(after(10 * MIN + 30_000));
        expect(await ask(paidOnTime)).toEqual(["settling", "settling"]);
        expect(await ask(empty)).toEqual(["settling", "settling"]);
        expect(await ask(decidedEmpty)).toEqual(["order_expired", "order_expired"]);
        expect(await ask(plain)).toEqual(["order_expired", "order_expired"]);
    });

    it("an unpaid row read before its deposit settled answers settling", async () => {
        // The settle committed between this request's order read and its deposit read, and the
        // transfers it paid are no longer open on-time money
        const stale = await withDeposit({ decided: true, settled: true });
        const decided = await withDeposit({ decided: true });
        app.now.set(after(15 * MIN + 30_000));
        expect(await ask(stale)).toEqual(["settling", "settling"]);
        expect(await ask(decided)).toEqual(["order_expired", "order_expired"]);
    });
});

describe("transfer payments", () => {
    const b58 = (n: number, len: 32 | 64) => getBase58Decoder().decode(Buffer.alloc(len, n));
    const SENDER = b58(21, 32);

    async function redeemTransfer(payerCounted: boolean) {
        const flag = app.settings.router;
        const was = flag.token_payer_claims;
        const before = app.log.lines.length;
        const sweep = b58(payerCounted ? 22 : 23, 64);
        try {
            flag.token_payer_claims = true;
            const seeded = await seedPaid({ payer: SENDER });
            await app.pool.query("update orders set paid_via = 'transfer' where id = $1", [
                seeded.order.id,
            ]);
            await seedPayment(app.pool, seeded.order.id, {
                payer: SENDER,
                txSignature: sweep,
                payerCounted,
                multiSender: !payerCounted,
                splitMinMicros: payerCounted ? null : 1_000,
            });
            const r = await post(app, "/v1/orders", {
                orderId: seeded.order.id,
                claim: seeded.claim,
            });
            expect(r.body.status).toBe("paid");
            return {
                body: r.body as { orderToken: string; paymentResponse?: { transaction: string } },
                claims: tokenClaims(r.body.orderToken) as Record<string, unknown>,
                lines: app.log.lines.slice(before),
                sweep,
            };
        } finally {
            flag.token_payer_claims = was;
        }
    }

    it("transfer order token names the sender, Bugnet's fee payer and the sweep", async () => {
        const r = await redeemTransfer(true);
        expect(r.claims).toMatchObject({
            payer: SENDER,
            fee_payer: app.feePayer.address,
            tx: r.sweep,
        });
        expect(r.body.paymentResponse?.transaction).toBe(r.sweep);
    });

    it("several senders: no payer claims and no warning", async () => {
        const r = await redeemTransfer(false);
        for (const key of ["payer", "fee_payer", "tx"]) expect(key in r.claims).toBe(false);
        expect(r.lines.some((l) => l.msg === "order token payer claims dropped")).toBe(false);
        expect(
            r.lines.filter((l) => l.msg === "payer claims left out: several sending wallets"),
        ).toHaveLength(1);
    });

    it("deposit addresses are blocked payees", async () => {
        const keys = new DepositKeys(new Map([[1, Buffer.alloc(32, 7)]]), 1);
        const { order } = await seed();
        const dep = (await ensureDeposit(app.pool, keys, order, app.now.get()))!;
        expect(await blockedAmong(app.pool, [dep.address, "Other"])).toEqual(
            new Set([dep.address]),
        );
    });
});
