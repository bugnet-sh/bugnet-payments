import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import {
    ConfigError,
    loadSettings,
    parseSettings,
    readSecrets,
    rpcUrlsOf,
    SECRET_VARS,
    secretsEnv,
    secretValues,
    type Settings,
} from "./config.ts";
import { jsonLog } from "./log.ts";

const ADDR = "11111111111111111111111111111111";
const ORDER_SEED = Buffer.alloc(32, 1);
const CLAIM_KEY = Buffer.alloc(32, 2);
const DEPOSIT_SEED = Buffer.alloc(32, 3);
const PAYMENTS_TOKEN = "gateway-to-payments-0123456789abcdef";
const ROUTER_TOKEN = "payments-to-router-0123456789abcdef";

function settings(router: Partial<Settings["router"]> = {}): Settings {
    const s = parseSettings(`[solana]\nrecipient = "${ADDR}"`, "t.toml");
    return { ...s, router: { ...s.router, ...router } };
}

const RPC_DEFAULTS = {
    attempt_timeout: 3000,
    first_attempt_timeouts: {
        getAccountInfo: 1000,
        getBalance: 1000,
        getBlockHeight: 1000,
        getEpochInfo: 1000,
        getLatestBlockhash: 1000,
        getMultipleAccounts: 1500,
        getSlot: 1000,
        getTokenAccountBalance: 1000,
        simulateTransaction: 1500,
    },
    max_attempts: 3,
    max_slot_lag: 50,
    probe_every: 60000,
    history_check_every: 3600000,
    breaker_failures: 5,
    breaker_open: 30000,
    all_down_alarm_after: 30000,
    lag_alarm_after: 120000,
    limited_alarm_after: 300000,
    background_share: 0.6,
    usage_flush_every: 60000,
    snapshot_every: 15000,
};

function rpcToml(lines: string): string {
    return `[solana]\nrecipient = "${ADDR}"\n[solana.rpc]\n${lines}`;
}

const X_DOMAIN_LIST = "https://one.x.example/?api-key=k1,https://two.x.example/v2/k2";

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
        BUGNET_PAYMENTS_TOKEN: PAYMENTS_TOKEN,
        BUGNET_PAYMENTS_ROUTER_TOKEN: ROUTER_TOKEN,
        BUGNET_ORDER_PRIVATE_KEY: ORDER_SEED.toString("base64"),
        BUGNET_CLAIM_KEY: CLAIM_KEY.toString("base64"),
        BUGNET_DEPOSIT_SEED: DEPOSIT_SEED.toString("base64"),
        BUGNET_FEE_PAYER_KEY: "fee-payer-key",
        BUGNET_REFUND_KEY: "refund-key",
        BUGNET_SOLANA_RPC_URL: "https://rpc.example/?api-key=k",
    };
    for (const [name, value] of Object.entries(overrides)) {
        if (value === undefined) delete env[name];
        else env[name] = value;
    }
    return env;
}

describe("parseSettings", () => {
    it("database.pool_max defaults to 20", () => {
        expect(parseSettings(`[solana]\nrecipient = "${ADDR}"`, "t").database.pool_max).toBe(20);
    });

    it("defaults match the spec", () => {
        const s = parseSettings(`[solana]\nrecipient = "${ADDR}"`, "t.toml");
        expect(s.solana.network).toBe("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
        expect(s.solana.usdc_mint).toBe("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
        expect(s.solana.max_compute_units).toBe(50_000);
        expect(s.solana.max_priority_fee_micro_lamports).toBe(10_000);
        expect(s.solana.max_required_signatures).toBe(2);
        expect(s.solana.transaction_versions).toEqual([0]);
        expect(s.solana.blockhash_cache_ttl).toBe(8_000);
        expect(s.solana.rpc_timeout).toBe(10_000);
        expect(s.orders.unpaid_ttl).toBe(900_000);
        expect(s.orders.unredeemed_refund_after).toBe(1_800_000);
        expect(s.orders.token_ttl).toBe(600_000);
        expect(s.orders.router_grace).toBe(120_000);
        expect(s.orders.attempts_per_order_per_minute).toBe(5);
        expect(s.solana.fee_payer_boot_min_lamports).toBe(100_000_000);
        expect(s.alarms.fee_payer_min_lamports).toBe(100_000_000);
        expect(s.alarms.max_lamports_per_order).toBe(20_000);
        expect(s.limits.status_per_ip_per_minute).toBe(240);
        expect(s.router.check_payer).toBe(false);
        expect(s.router.get_order).toBe(false);
        expect(s.router.token_payer_claims).toBe(false);
        expect(s.http.public_listen).toBe("127.0.0.1:8450");
        expect(s.http.internal_listen).toBe("127.0.0.1:8447");
    });

    it("dev.toml lowers the fee-payer thresholds to fit the funded test wallet", () => {
        const s = loadSettings("config/dev.toml");
        expect(s.solana.fee_payer_boot_min_lamports).toBe(20_000_000);
        expect(s.alarms.fee_payer_min_lamports).toBe(20_000_000);
        expect(s.solana.recipient).toBe("Bhhc3XNdjtCNr3pj2aZwhCt8pHwsU8wRL7dqJNDZEExw");
        expect(s.http.public_url).toBe("http://127.0.0.1:8450");
    });

    it("refuses transaction versions other than [0]", () => {
        expect(() =>
            parseSettings(`[solana]\nrecipient = "${ADDR}"\ntransaction_versions = [0, 1]`, "t"),
        ).toThrow(/solana.transaction_versions: only \[0\] is supported/);
    });

    it("example.toml lists every setting at exactly its schema default", () => {
        const text = readFileSync("config/example.toml", "utf8");
        expect(text).toContain('recipient = ""');
        const filled = text.replace('recipient = ""', `recipient = "${ADDR}"`);
        const defaults = parseSettings(`[solana]\nrecipient = "${ADDR}"`, "minimal.toml");
        expect(parseSettings(filled, "example.toml")).toEqual(defaults);
        const listed = parse(text) as Record<string, Record<string, unknown>>;
        const keys = (doc: object) =>
            Object.fromEntries(
                Object.entries(doc).map(([table, fields]) => [table, Object.keys(fields).sort()]),
            );
        expect(keys(listed)).toEqual(keys(defaults));
    });

    it("names an unknown key", () => {
        expect(() =>
            parseSettings(`[solana]\nrecipient = "${ADDR}"\nmax_compute_unit = 1`, "t"),
        ).toThrow(/unknown key solana.max_compute_unit/);
    });

    it("refuses a network other than mainnet", () => {
        const devnet = `network = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"`;
        expect(() => parseSettings(`[solana]\nrecipient = "${ADDR}"\n${devnet}`, "t")).toThrow(
            /solana.network/,
        );
    });

    it("requires https public_url unless loopback", () => {
        const solana = `[solana]\nrecipient = "${ADDR}"`;
        expect(() =>
            parseSettings(`[http]\npublic_url = "http://pay.bugnet.sh"\n${solana}`, "t"),
        ).toThrow(/http.public_url/);
        expect(() =>
            parseSettings(`[http]\npublic_url = "http://127.0.0.1:8450"\n${solana}`, "t"),
        ).not.toThrow();
    });

    it("bounds solana.rpc_timeout from 1s to 60s", () => {
        const timeout = (value: string) =>
            parseSettings(`[solana]\nrecipient = "${ADDR}"\nrpc_timeout = "${value}"`, "t").solana
                .rpc_timeout;
        expect(timeout("1s")).toBe(1_000);
        expect(timeout("1000ms")).toBe(1_000);
        expect(timeout("60s")).toBe(60_000);
        expect(timeout("1m")).toBe(60_000);
        for (const value of ["999ms", "61s", "0s", "2m"]) {
            expect(() => timeout(value)).toThrow(/solana.rpc_timeout: from 1s to 60s/);
        }
        expect(() => timeout("10")).toThrow(/solana.rpc_timeout: a duration/);
    });

    it("bounds every jobs interval from 1ms to 24h", () => {
        const every = (key: string, value: string) =>
            parseSettings(`[solana]\nrecipient = "${ADDR}"\n[jobs]\n${key} = "${value}"`, "t").jobs;
        for (const key of ["sweep_every", "reconcile_every", "refunds_every", "alarms_every"]) {
            expect(every(key, "1ms")).toMatchObject({ [key]: 1 });
            expect(every(key, "24h")).toMatchObject({ [key]: 86_400_000 });
            for (const value of ["0s", "0ms", "1441m", "25h", "999999h"]) {
                expect(() => every(key, value)).toThrow(`jobs.${key}: from 1ms to 24h`);
            }
        }
    });

    it("requires an https router.url unless loopback, as every call carries the router token", () => {
        const router = (url: string) =>
            parseSettings(`[solana]\nrecipient = "${ADDR}"\n[router]\nurl = "${url}"`, "t").router
                .url;
        expect(() => router("http://10.0.0.5:8080")).toThrow(
            "t: router.url: must be https unless the host is loopback",
        );
        expect(() => router("http://router.bugnet.internal:8080")).toThrow(/router.url/);
        expect(router("http://127.0.0.1:38080")).toBe("http://127.0.0.1:38080");
        expect(router("http://[::1]:8080")).toBe("http://[::1]:8080");
        expect(router("https://10.0.0.5:8443")).toBe("https://10.0.0.5:8443");
    });

    it("accepts router.get_order = true", () => {
        const s = parseSettings(`[solana]\nrecipient = "${ADDR}"\n[router]\nget_order = true`, "t");
        expect(s.router.get_order).toBe(true);
    });

    it("keeps router.minutes_claim off by default and takes only a boolean", () => {
        const router = (line: string) =>
            parseSettings(`[solana]\nrecipient = "${ADDR}"\n[router]\n${line}`, "t").router;
        expect(parseSettings(`[solana]\nrecipient = "${ADDR}"`, "t").router.minutes_claim).toBe(
            false,
        );
        expect(router("minutes_claim = true").minutes_claim).toBe(true);
        expect(() => router('minutes_claim = "yes"')).toThrow(/router.minutes_claim/);
    });
});

describe("[solana.rpc] settings", () => {
    it("rpc defaults", () => {
        const rpc = parseSettings(`[solana]\nrecipient = "${ADDR}"`, "t.toml").solana.rpc;
        expect(rpc).toEqual(RPC_DEFAULTS);
        expect(rpc).not.toHaveProperty("absence_quorum");
        expect(rpc).not.toHaveProperty("send_fanout");
    });

    it("example.toml parses to the rpc defaults", () => {
        const text = readFileSync("config/example.toml", "utf8");
        const filled = text.replace('recipient = ""', `recipient = "${ADDR}"`);
        expect(parseSettings(filled, "example.toml").solana.rpc).toEqual(RPC_DEFAULTS);
    });

    it("the TOML holds no endpoint list", () => {
        const toml = `[solana]\nrecipient = "${ADDR}"\n[[solana.rpc.endpoints]]\nurl = "https://a.example"`;
        expect(() => parseSettings(toml, "t")).toThrow("unknown key solana.rpc.endpoints");
    });

    it("first attempt timeouts stay within attempt_timeout", () => {
        expect(() =>
            parseSettings(rpcToml(`[solana.rpc.first_attempt_timeouts]\ngetSlot = "4s"`), "t"),
        ).toThrow("solana.rpc.first_attempt_timeouts.getSlot: at most solana.rpc.attempt_timeout");
    });

    it("first_attempt_timeouts names table methods", () => {
        const toml = rpcToml(`[solana.rpc.first_attempt_timeouts]\ngetVoteAccounts = "1s"`);
        expect(() => parseSettings(toml, "t")).toThrow(
            "solana.rpc.first_attempt_timeouts.getVoteAccounts: not a routed method",
        );
        for (const key of ["toString", "constructor"]) {
            const inherited = rpcToml(`[solana.rpc.first_attempt_timeouts]\n${key} = "1s"`);
            expect(() => parseSettings(inherited, "t")).toThrow(
                `solana.rpc.first_attempt_timeouts.${key}: not a routed method`,
            );
        }
    });

    it("max_slot_lag is from 1 to 80", () => {
        for (const lag of [81, 0]) {
            expect(() => parseSettings(rpcToml(`max_slot_lag = ${lag}`), "t")).toThrow(
                "from 1 to 80",
            );
        }
        expect(parseSettings(rpcToml("max_slot_lag = 80"), "t").solana.rpc.max_slot_lag).toBe(80);
    });

    it("background_share is bounded", () => {
        for (const share of ["0", "1.5"]) {
            expect(() => parseSettings(rpcToml(`background_share = ${share}`), "t")).toThrow(
                /solana.rpc.background_share/,
            );
        }
        expect(
            parseSettings(rpcToml("background_share = 1"), "t").solana.rpc.background_share,
        ).toBe(1);
    });
});

describe("readSecrets", () => {
    it("decodes the 32-byte keys and keeps the rest as given", () => {
        const s = readSecrets(validEnv(), settings());
        expect(s.orderSeed.equals(ORDER_SEED)).toBe(true);
        expect(s.claimKey.equals(CLAIM_KEY)).toBe(true);
        expect(s.paymentsToken).toBe(PAYMENTS_TOKEN);
        expect(s.routerToken).toBe(ROUTER_TOKEN);
        expect(s.feePayerKey).toBe("fee-payer-key");
        expect(s.refundKey).toBe("refund-key");
        expect(s.rpcUrls).toEqual(["https://rpc.example/?api-key=k"]);
    });

    it("readSecrets reads the list in order", () => {
        const env = validEnv({
            BUGNET_SOLANA_RPC_URL: undefined,
            BUGNET_SOLANA_RPC_URLS: "https://a.example/?api-key=k1,https://b.example/v2/k2",
        });
        const s = readSecrets(env, settings());
        expect(s.rpcUrls).toEqual(["https://a.example/?api-key=k1", "https://b.example/v2/k2"]);
        expect(s.rpcUrlsFrom).toBe("BUGNET_SOLANA_RPC_URLS");
        expect(s.rpcSingleIgnored).toBe(false);
    });

    it("without the list, the single URL is used", () => {
        for (const env of [validEnv(), validEnv({ BUGNET_SOLANA_RPC_URLS: "  " })]) {
            const s = readSecrets(env, settings());
            expect(s.rpcUrls).toEqual(["https://rpc.example/?api-key=k"]);
            expect(s.rpcUrlsFrom).toBe("BUGNET_SOLANA_RPC_URL");
            expect(s.rpcSingleIgnored).toBe(false);
        }
    });

    it("the list wins over the single URL", () => {
        const env = validEnv({ BUGNET_SOLANA_RPC_URLS: "https://a.example/,https://b.example/" });
        const s = readSecrets(env, settings());
        expect(s.rpcUrls).toEqual(["https://a.example/", "https://b.example/"]);
        expect(s.rpcUrlsFrom).toBe("BUGNET_SOLANA_RPC_URLS");
        expect(s.rpcSingleIgnored).toBe(true);
    });

    it("one RPC variable must be set", () => {
        expect(() =>
            readSecrets(validEnv({ BUGNET_SOLANA_RPC_URL: undefined }), settings()),
        ).toThrow("BUGNET_SOLANA_RPC_URLS or BUGNET_SOLANA_RPC_URL must be set");
        expect(() => rpcUrlsOf({ BUGNET_SOLANA_RPC_URL: " " })).toThrow(
            new ConfigError("BUGNET_SOLANA_RPC_URLS or BUGNET_SOLANA_RPC_URL must be set"),
        );
    });

    it("the single URL holds one URL", () => {
        const single = (url: string) => () =>
            readSecrets(validEnv({ BUGNET_SOLANA_RPC_URL: url }), settings());
        expect(single("https://a.example,https://b.example")).toThrow(
            "BUGNET_SOLANA_RPC_URL must hold one URL; put a list in BUGNET_SOLANA_RPC_URLS",
        );
        expect(single("http://a.example")).toThrow(
            "BUGNET_SOLANA_RPC_URL must be an https URL (http only on a loopback host)",
        );
    });

    it("list problems reach the ConfigError by position", () => {
        const env = validEnv({
            BUGNET_SOLANA_RPC_URLS: "https://a.example/?api-key=SECRETKEY1,http://b.example",
        });
        let message = "";
        try {
            readSecrets(env, settings());
        } catch (e) {
            expect(e).toBeInstanceOf(ConfigError);
            message = (e as Error).message;
        }
        expect(message).toContain("BUGNET_SOLANA_RPC_URLS rpc2 must be an https URL");
        expect(message).not.toContain("SECRETKEY1");
        expect(message).not.toContain("b.example");
    });

    it("the list check runs in readSecrets", () => {
        const s = parseSettings(rpcToml("absence_quorum = 2"), "t");
        expect(() => readSecrets(validEnv({ BUGNET_SOLANA_RPC_URLS: X_DOMAIN_LIST }), s)).toThrow(
            "solana.rpc.absence_quorum: 2 needs URLs on 2 different domains",
        );
    });

    it("rpcUrlsOf reads the URLs by the same rules", () => {
        expect(rpcUrlsOf({ BUGNET_SOLANA_RPC_URLS: X_DOMAIN_LIST })).toEqual(
            X_DOMAIN_LIST.split(","),
        );
        expect(rpcUrlsOf({ BUGNET_SOLANA_RPC_URL: "https://a.example/" })).toEqual([
            "https://a.example/",
        ]);
        expect(() => rpcUrlsOf({ BUGNET_SOLANA_RPC_URLS: "https://a.example,nope" })).toThrow(
            new ConfigError("BUGNET_SOLANA_RPC_URLS rpc2 is not a URL"),
        );
    });

    it("names every bad secret and never echoes a value", () => {
        const env = validEnv({ BUGNET_FEE_PAYER_KEY: undefined, BUGNET_ORDER_PRIVATE_KEY: "AAAA" });
        expect(() => readSecrets(env, settings())).toThrow(
            /BUGNET_FEE_PAYER_KEY[\s\S]*BUGNET_ORDER_PRIVATE_KEY/,
        );
        try {
            readSecrets(env, settings());
        } catch (e) {
            expect(String(e)).not.toContain("AAAA");
        }
    });

    it.each(["BUGNET_PAYMENTS_TOKEN", "BUGNET_PAYMENTS_ROUTER_TOKEN", "BUGNET_SOLANA_RPC_URL"])(
        "refuses %s with whitespace inside, such as a comment kept by systemd",
        (name) => {
            const value = "s3cr3t-value           # shared with the gateway";
            const env = validEnv({ [name]: value });
            expect(() => readSecrets(env, settings())).toThrow(
                `${name} must not contain whitespace`,
            );
            try {
                readSecrets(env, settings());
            } catch (e) {
                expect(String(e)).not.toContain("s3cr3t");
            }
        },
    );

    it("needs a router token only when a router flag is on, and it must differ", () => {
        expect(() =>
            readSecrets(validEnv({ BUGNET_PAYMENTS_ROUTER_TOKEN: undefined }), settings()),
        ).not.toThrow();
        const on = settings({ check_payer: true });
        expect(() =>
            readSecrets(validEnv({ BUGNET_PAYMENTS_ROUTER_TOKEN: undefined }), on),
        ).toThrow(/BUGNET_PAYMENTS_ROUTER_TOKEN/);
        expect(() =>
            readSecrets(validEnv({ BUGNET_PAYMENTS_ROUTER_TOKEN: PAYMENTS_TOKEN }), on),
        ).toThrow(/must differ/);
    });

    it("refuses a gateway token shorter than 32 characters, naming it, never its value", () => {
        const short = "s3cr3t-0123456789abcdef-0123456";
        expect(short).toHaveLength(31);
        const env = validEnv({ BUGNET_PAYMENTS_TOKEN: short });
        expect(() => readSecrets(env, settings())).toThrow(
            /^BUGNET_PAYMENTS_TOKEN must be at least 32 characters$/,
        );
        expect(() => readSecrets(env, settings())).not.toThrow(/s3cr3t/);
        expect(() =>
            readSecrets(validEnv({ BUGNET_PAYMENTS_TOKEN: `${short}x` }), settings()),
        ).not.toThrow();
    });

    it("refuses a router token shorter than 32 characters whenever one is set", () => {
        const short = "s3cr3t-0123456789abcdef-0123456";
        const env = validEnv({ BUGNET_PAYMENTS_ROUTER_TOKEN: short });
        for (const flag of ["check_payer", "get_order"] as const) {
            expect(() => readSecrets(env, settings({ [flag]: true }))).toThrow(
                /^BUGNET_PAYMENTS_ROUTER_TOKEN must be at least 32 characters$/,
            );
            expect(() => readSecrets(env, settings({ [flag]: true }))).not.toThrow(/s3cr3t/);
        }
        // With no router flag the token still guards stats totals
        expect(() => readSecrets(env, settings())).toThrow(
            /^BUGNET_PAYMENTS_ROUTER_TOKEN must be at least 32 characters$/,
        );
        expect(() =>
            readSecrets(validEnv({ BUGNET_PAYMENTS_ROUTER_TOKEN: "dev" }), settings()),
        ).toThrow(/^BUGNET_PAYMENTS_ROUTER_TOKEN must be at least 32 characters$/);
        expect(() =>
            readSecrets(validEnv({ BUGNET_PAYMENTS_ROUTER_TOKEN: "" }), settings()),
        ).not.toThrow();
        expect(() =>
            readSecrets(
                validEnv({ BUGNET_PAYMENTS_ROUTER_TOKEN: `${short}x` }),
                settings({ get_order: true }),
            ),
        ).not.toThrow();
    });
});

describe("secret redaction list", () => {
    it("names every variable of .env.example except the account index", () => {
        const names = [...readFileSync(".env.example", "utf8").matchAll(/^([A-Z0-9_]+)=/gm)].map(
            (m) => m[1],
        );
        expect(names).toContain("BUGNET_TEST_PAYER_ACCOUNT_INDEX");
        expect([...SECRET_VARS].sort()).toEqual(
            names.filter((n) => n !== "BUGNET_TEST_PAYER_ACCOUNT_INDEX").sort(),
        );
    });

    it("gives every loaded secret back in its variable's form", () => {
        const single = validEnv({ BUGNET_ALLOWANCE_KEY: "", BUGNET_X402_TLS_KEY: "" });
        const list = validEnv({
            BUGNET_ALLOWANCE_KEY: "",
            BUGNET_X402_TLS_KEY: "",
            BUGNET_SOLANA_RPC_URL: undefined,
            BUGNET_SOLANA_RPC_URLS: "https://a.example/?api-key=k1,https://b.example/v2/k2",
        });
        for (const env of [single, list]) {
            const secrets = readSecrets(env, settings());
            expect(secrets.depositSeedPrevious).toBeNull();
            expect(secretsEnv(secrets)).toEqual(env);
            expect(Object.keys(secretsEnv(secrets))).toHaveLength(Object.keys(env).length);
        }
    });

    it("secretValues redacts the deposit seeds", () => {
        const a = Buffer.alloc(32, 4).toString("base64");
        const b = Buffer.alloc(32, 5).toString("base64");
        const values = secretValues({ BUGNET_DEPOSIT_SEED: a, BUGNET_DEPOSIT_SEED_PREVIOUS: b });
        expect(values).toContain(a);
        expect(values).toContain(b);
    });

    it("keeps each set secret once, longest first, and nothing else", () => {
        const values = secretValues(
            { BUGNET_PAYMENTS_TOKEN: "abc", BUGNET_REFUND_KEY: "  ", HOME: "/home/x" },
            { BUGNET_TEST_PAYER_MNEMONIC: "w1 w2 w3", BUGNET_CLAIM_KEY: "abc", PATH: "/bin" },
            { BUGNET_TEST_PG_URL: "postgres://u:abc@h/db", BUGNET_FEE_PAYER_KEY: "" },
        );
        expect(values).toEqual(["postgres://u:abc@h/db", "w1 w2 w3", "abc"]);
    });

    it("redacts the whole RPC list and each URL in it", () => {
        const a = "https://a.example/?k=0123456789abcdef0123";
        const b = "https://b.example/v2/abcdefghijklmnop1234";
        const list = `${a}, ${b},`;
        expect(secretValues({ BUGNET_SOLANA_RPC_URLS: list })).toEqual([
            list,
            a,
            b,
            "0123456789abcdef0123",
            "abcdefghijklmnop1234",
            "a.example",
            "b.example",
        ]);
    });

    it("secretValues redacts each URL, its key and its host", () => {
        const url = "https://one.x.example/?api-key=0123456789abcdef0123";
        expect(secretValues({ BUGNET_SOLANA_RPC_URL: url })).toEqual([
            url,
            "0123456789abcdef0123",
            "one.x.example",
        ]);
        const loopback = "http://127.0.0.1:8899/abcdefghijklmnop1234";
        expect(secretValues({ BUGNET_SOLANA_RPC_URL: loopback })).toEqual([
            loopback,
            "abcdefghijklmnop1234",
        ]);
    });

    it("secretValues never throws on an item that is not a URL", () => {
        const env = { BUGNET_SOLANA_RPC_URLS: "nope,x.example/?api-key=0123456789abcdef0123" };
        let values: string[] = [];
        expect(() => (values = secretValues(env))).not.toThrow();
        expect(values).toContain("x.example/?api-key=0123456789abcdef0123");
    });
});

const WALLET = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";
const SOLANA = `[solana]\nrecipient = "${ADDR}"`;
const PEM = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----\n";
const X402_DEFAULTS = {
    enabled: false,
    allowance_wallet: "",
    listen: "127.0.0.1:8449",
    tls_cert_file: "/etc/bugnet/payments/x402-server.pem",
    client_ca_file: "/etc/bugnet/internal-ca.pem",
    client_name: "bugnet-egress.internal",
    indexed_services_file: "/etc/bugnet/payments/x402-index.json",
    session_fee_micros: 3_000,
    min_allowance_micros: 100_000,
    suggested_allowance_micros: 1_000_000,
    max_allowance_per_sandbox_micros: 5_000_000,
    max_price_per_call_micros: 500_000,
    default_spend_per_minute_micros: 500_000,
    min_spend_per_minute_micros: 10_000,
    max_spend_per_minute_micros: 5_000_000,
    max_services: 5,
    max_new_services_per_order: 5,
    refund_min_micros: 10_000,
    pool_max_micros: 50_000_000,
    pool_unpaid_max_micros: 10_000_000,
    pool_high_alarm_percent: 80,
    unpaid_allowance_order_ttl: 300_000,
    outflow_daily_cap_micros: 100_000_000,
    unlisted_daily_cap_micros: 20_000_000,
    payto_daily_cap_unlisted_micros: 20_000_000,
    payto_daily_cap_indexed_micros: 200_000_000,
    refund_daily_cap_micros: 50_000_000,
    max_open_payments_per_placement: 8,
    unreliable_after: 3,
    signed_payload_keep: 45_000,
    sign_timeout: 2_000,
    lookup_timeout: 500,
    reserved_release_after: 30_000,
    release_every: 5_000,
    seller_compute_unit_limit: 20_000,
    seller_compute_unit_price_micro_lamports: 1,
    seller_compute_unit_price_max_micro_lamports: 1_000,
    seller_memo_max_bytes: 32,
    fast_pass_every: 5_000,
    fast_pass_limit: 100,
    mirror_every: 5_000,
    mirror_idle_every: 60_000,
    mirror_page_size: 1_000,
    mirror_rescan_slots: 300,
    balance_mismatch_after: 120_000,
    tail_lag_alarm_after: 180_000,
    rpc_calls_per_hour_alarm: 5_000,
    signer_check_stale_after: 120_000,
    unresolved_alarm_after: 600_000,
    close_check_every: 60_000,
    close_check_after: 600_000,
    close_unverifiable_after: 1_800_000,
    close_every: 5_000,
    close_slow_alarm_after: 600_000,
    resign_wait_alarm_after: 600_000,
    cold_transfer_check_every: 300_000,
    cold_transfer_max_age: 3_600_000,
    cold_transfer_threshold_micros: 20_000_000,
    cold_transfer_verify_age: 60_000,
    events_every: 2_000,
    events_batch: 50,
    events_max_backoff: 300_000,
    events_stuck_alarm_after: 600_000,
    cert_expiry_alarm_before: 2_592_000_000,
};
const x402 = (lines: string) => parseSettings(`${SOLANA}\n[x402]\n${lines}`, "t");
const withWallet = () => x402(`allowance_wallet = "${WALLET}"`);

describe("[x402] settings", () => {
    it("parses the [x402] defaults of 7.16", () => {
        const s = parseSettings(SOLANA, "t");
        expect(s.x402).toEqual(X402_DEFAULTS);
        expect(s.router.allowance_claim).toBe(false);
        expect(s.http.public_listen).toBe("127.0.0.1:8450");
    });
    it("refuses an unknown [x402] key", () => {
        expect(() => x402("foo = 1")).toThrow(/unknown key x402.foo/);
    });
    it("refuses an allowance_wallet that is not 32 bytes", () => {
        expect(() => x402(`allowance_wallet = "1${WALLET}"`)).toThrow(/x402.allowance_wallet/);
    });
    it("refuses a minimum above the default minute limit", () => {
        expect(() => x402("min_spend_per_minute_micros = 600000")).toThrow(
            /x402.min_spend_per_minute_micros/,
        );
    });
    it("refuses a default minute limit above the maximum", () => {
        expect(() => x402("max_spend_per_minute_micros = 400000")).toThrow(
            /x402.default_spend_per_minute_micros/,
        );
    });
    it("refuses allowance bounds out of order", () => {
        expect(() => x402("min_allowance_micros = 2000000")).toThrow(/x402.min_allowance_micros/);
        expect(() => x402("max_allowance_per_sandbox_micros = 900000")).toThrow(
            /x402.suggested_allowance_micros/,
        );
    });
    it("refuses a compute unit price above its maximum", () => {
        expect(() => x402("seller_compute_unit_price_micro_lamports = 2000")).toThrow(
            /x402.seller_compute_unit_price_micro_lamports/,
        );
    });
    it("refuses an unpaid pool above the pool", () => {
        expect(() => x402("pool_unpaid_max_micros = 60000000")).toThrow(
            /x402.pool_unpaid_max_micros/,
        );
    });
    it("bounds the alarm percent to 1..100", () => {
        expect(() => x402("pool_high_alarm_percent = 101")).toThrow(/pool_high_alarm_percent/);
        expect(() => x402("pool_high_alarm_percent = 0")).toThrow(/pool_high_alarm_percent/);
    });
    it("refuses enabled without a wallet", () => {
        expect(() => x402("enabled = true")).toThrow(/x402.enabled/);
        expect(x402(`enabled = true\nallowance_wallet = "${WALLET}"`).x402.enabled).toBe(true);
    });
    it("refuses a signed_payload_keep of 60s or more", () => {
        expect(() => x402('signed_payload_keep = "60s"')).toThrow(/x402.signed_payload_keep/);
    });
    it.each([
        "release_every",
        "fast_pass_every",
        "mirror_every",
        "mirror_idle_every",
        "close_check_every",
        "close_every",
        "cold_transfer_check_every",
        "events_every",
    ])("bounds x402.%s from 1ms to 24h", (key) => {
        expect(() => x402(`${key} = "0ms"`)).toThrow(new RegExp(`x402.${key}`));
        expect(() => x402(`${key} = "25h"`)).toThrow(new RegExp(`x402.${key}`));
        expect(x402(`${key} = "1ms"`).x402).toHaveProperty(key, 1);
        expect(x402(`${key} = "24h"`).x402).toHaveProperty(key, 86_400_000);
    });
    it.each(["sign_timeout", "lookup_timeout"])(
        "bounds x402.%s above 0 and at most 2^31-1ms",
        (key) => {
            expect(() => x402(`${key} = "0ms"`)).toThrow(new RegExp(`x402.${key}`));
            expect(() => x402(`${key} = "2147484s"`)).toThrow(new RegExp(`x402.${key}`));
            expect(x402(`${key} = "1ms"`).x402).toHaveProperty(key, 1);
            expect(x402(`${key} = "2147483s"`).x402).toHaveProperty(key, 2_147_483_000);
        },
    );
    it.each(["tls_cert_file", "client_ca_file", "indexed_services_file"])(
        "refuses an empty x402.%s",
        (key) => {
            expect(() => x402(`${key} = ""`)).toThrow(new RegExp(`x402.${key}`));
        },
    );
    it("refuses an x402 integer key below its minimum", () => {
        expect(() => x402("session_fee_micros = 0")).toThrow(/x402.session_fee_micros/);
    });
    it("example.toml equals the defaults", () => {
        const text = readFileSync("config/example.toml", "utf8").replace(
            'recipient = ""',
            `recipient = "${ADDR}"`,
        );
        const s = parseSettings(text, "example.toml");
        expect(s.x402).toEqual(X402_DEFAULTS);
        expect(s.router.allowance_claim).toBe(false);
    });
    it("dev.toml parses", () => {
        const s = loadSettings("config/dev.toml");
        expect(s.x402.enabled).toBe(false);
        expect(s.x402.allowance_wallet).toBe("");
        expect(s.x402.tls_cert_file).toBe(".dev/x402/x402-server.pem");
        expect(s.x402.client_ca_file).toBe(".dev/x402/internal-ca.pem");
        expect(s.x402.indexed_services_file).toBe(".dev/x402/x402-index.json");
    });
});

describe("readSecrets for x402", () => {
    it("requires the allowance key, the TLS key and the router token when allowance_wallet is set", () => {
        const env = validEnv({ BUGNET_PAYMENTS_ROUTER_TOKEN: undefined });
        expect(() => readSecrets(env, withWallet())).toThrow(
            new ConfigError(
                "BUGNET_ALLOWANCE_KEY must be set\nBUGNET_PAYMENTS_ROUTER_TOKEN must be set\nBUGNET_X402_TLS_KEY must be set",
            ),
        );
    });
    it("reads both secrets when allowance_wallet is set", () => {
        const s = readSecrets(
            validEnv({
                BUGNET_ALLOWANCE_KEY: "allowance-key",
                BUGNET_X402_TLS_KEY: Buffer.from(PEM).toString("base64"),
            }),
            withWallet(),
        );
        expect(s.allowanceKey).toBe("allowance-key");
        expect(s.x402TlsKey).toBe(PEM);
    });
    it("keeps the router token different from the gateway token when allowance_wallet is set", () => {
        const env = validEnv({
            BUGNET_ALLOWANCE_KEY: "k",
            BUGNET_X402_TLS_KEY: Buffer.from(PEM).toString("base64"),
            BUGNET_PAYMENTS_ROUTER_TOKEN: PAYMENTS_TOKEN,
        });
        expect(() => readSecrets(env, withWallet())).toThrow(/must differ/);
    });
    it.each(["not base64!", Buffer.from("hello").toString("base64")])(
        "refuses a TLS key that is not base64 of a PEM: %s",
        (value) => {
            const env = validEnv({ BUGNET_ALLOWANCE_KEY: "k", BUGNET_X402_TLS_KEY: value });
            let message = "";
            try {
                readSecrets(env, withWallet());
            } catch (e) {
                message = String(e);
            }
            expect(message).toContain(
                "BUGNET_X402_TLS_KEY must be standard base64 of a PEM private key",
            );
            expect(message).not.toContain(value);
        },
    );
    it.each([
        ["URL-safe characters", Buffer.from(PEM + "~~?>>").toString("base64url")],
        [
            "76-column wrapping",
            Buffer.from(PEM.repeat(3))
                .toString("base64")
                .replace(/(.{76})/g, "$1\n"),
        ],
        ["no BEGIN marker", Buffer.from("MC4CAQAwBQYDK2VwBCIEIA== PRIVATE KEY").toString("base64")],
    ])("refuses a TLS key with %s", (_name, value) => {
        const env = validEnv({ BUGNET_ALLOWANCE_KEY: "k", BUGNET_X402_TLS_KEY: value });
        expect(() => readSecrets(env, withWallet())).toThrow(
            "BUGNET_X402_TLS_KEY must be standard base64 of a PEM private key",
        );
    });
    it("needs neither secret when allowance_wallet is empty", () => {
        const s = readSecrets(
            validEnv({ BUGNET_ALLOWANCE_KEY: "set", BUGNET_X402_TLS_KEY: "set" }),
            settings(),
        );
        expect(s.allowanceKey).toBe("");
        expect(s.x402TlsKey).toBe("");
    });
});

describe("x402 secret redaction", () => {
    it("redacts the two new secrets, the TLS key also as its decoded PEM", () => {
        const env = {
            BUGNET_ALLOWANCE_KEY: "allowance-secret-value",
            BUGNET_X402_TLS_KEY: Buffer.from(PEM).toString("base64"),
        };
        const out: string[] = [];
        const log = jsonLog("payments", { secrets: secretValues(env), write: (l) => out.push(l) });
        log.error(`k=${env.BUGNET_ALLOWANCE_KEY} b=${env.BUGNET_X402_TLS_KEY} p=${PEM}`);
        expect(out[0]).not.toContain("allowance-secret-value");
        expect(out[0]).not.toContain(env.BUGNET_X402_TLS_KEY);
        expect(out[0]).not.toContain("MC4CAQAwBQYDK2VwBCIEIA==");
        expect(out[0]!.match(/\[redacted\]/g)).toHaveLength(3);
    });
    it("never adds a decoded value that is not a PEM", () => {
        expect(secretValues({ BUGNET_X402_TLS_KEY: "c2hvcnQ=" })).toEqual(["c2hvcnQ="]);
    });
});

const DEPOSITS_DEFAULTS = {
    enabled: true,
    seed_version: 1,
    busy_every: 2_000,
    idle_every: 20_000,
    closed_every: 120_000,
    watch_after_close: 86_400_000,
    settle_grace: 60_000,
    expire_hard_after: 300_000,
    expire_hard_max: 1_800_000,
    viewer_ttl: 30_000,
    max_open: 500,
    rented_per_ip: 1,
    rented_per_block: 2,
    unpaid_create_lamports_per_hour: 1_000_000,
    refund_min_micros: 1_000,
    max_late_returns: 2,
    free_moves_lamports_per_hour: 2_000_000,
    returns_per_owner_per_hour: 6,
    payer_recheck_every: 10_000,
    max_split_owners: 4,
    compute_unit_limit: 40_000,
    compute_unit_price_micro_lamports: 10_000,
    max_attempts: 3,
    close_retry_after: [120_000, 600_000, 3_600_000],
    scan_page_size: 1_000,
    scan_max_pages: 10,
    scan_max_transactions: 200,
    scan_time_box: 1_500,
    move_check_after: 2_000,
    resend_after: 10_000,
    index_lag_alarm_after: 30_000,
    rpc_calls_per_second: 3,
    rpc_calls_per_day: 30_000,
    rpc_calls_per_hour_alarm: 6_000,
};
const deposits = (lines: string) => parseSettings(`${SOLANA}\n[deposits]\n${lines}`, "t");

describe("[deposits] settings", () => {
    it("deposits defaults", () => {
        expect(parseSettings(SOLANA, "t").deposits).toEqual(DEPOSITS_DEFAULTS);
    });

    it("limits defaults", () => {
        expect(parseSettings(SOLANA, "t").limits).toMatchObject({
            balance_per_ip_per_minute: 20,
            balance_rpc_per_minute: 30,
            report_per_ip_per_minute: 10,
            ipv6_block_multiple: 4,
        });
    });

    it("example.toml parses to the defaults", () => {
        const text = readFileSync("config/example.toml", "utf8").replace(
            'recipient = ""',
            `recipient = "${ADDR}"`,
        );
        const example = parseSettings(text, "example.toml");
        const defaults = parseSettings(SOLANA, "t");
        expect(example.deposits).toEqual(defaults.deposits);
        expect(example.limits).toEqual(defaults.limits);
    });

    it("scan_page_size stays from 1 to 1,000", () => {
        expect(() => deposits("scan_page_size = 0")).toThrow(ConfigError);
        expect(() => deposits("scan_page_size = 1001")).toThrow(/deposits.scan_page_size/);
        expect(deposits("scan_page_size = 1000").deposits.scan_page_size).toBe(1_000);
    });

    it("close_retry_after refuses an empty list", () => {
        expect(() => deposits("close_retry_after = []")).toThrow(ConfigError);
        expect(() => deposits("close_retry_after = []")).toThrow(/deposits.close_retry_after/);
    });

    it("rpc_calls_per_second stays at most 5", () => {
        expect(() => deposits("rpc_calls_per_second = 6")).toThrow(ConfigError);
        expect(deposits("rpc_calls_per_second = 5").deposits.rpc_calls_per_second).toBe(5);
    });

    it("expire_hard_max is at least expire_hard_after", () => {
        expect(() => deposits('expire_hard_max = "1m"')).toThrow(ConfigError);
        expect(() => deposits('expire_hard_max = "1m"')).toThrow(
            "deposits.expire_hard_max: must be at least expire_hard_after",
        );
        expect(deposits('expire_hard_max = "5m"').deposits.expire_hard_max).toBe(300_000);
    });

    it.each([
        "max_attempts",
        "max_late_returns",
        "rented_per_ip",
        "rented_per_block",
        "returns_per_owner_per_hour",
        "max_split_owners",
        "scan_max_pages",
        "scan_max_transactions",
        "rpc_calls_per_day",
    ])("deposits.%s is at least 1", (key) => {
        expect(() => deposits(`${key} = 0`)).toThrow(new RegExp(`deposits.${key}`));
        expect(deposits(`${key} = 1`).deposits).toHaveProperty(key, 1);
    });

    it("limits.ipv6_block_multiple is at least 1", () => {
        const limits = (n: number) =>
            parseSettings(`${SOLANA}\n[limits]\nipv6_block_multiple = ${n}`, "t").limits;
        expect(() => limits(0)).toThrow(/limits.ipv6_block_multiple/);
        expect(limits(1).ipv6_block_multiple).toBe(1);
    });

    it.each(["busy_every", "idle_every", "closed_every", "payer_recheck_every"])(
        "bounds deposits.%s from 1ms to 24h",
        (key) => {
            expect(() => deposits(`${key} = "0ms"`)).toThrow(new RegExp(`deposits.${key}`));
            expect(() => deposits(`${key} = "25h"`)).toThrow(new RegExp(`deposits.${key}`));
            expect(deposits(`${key} = "24h"`).deposits).toHaveProperty(key, 86_400_000);
        },
    );

    it("refund_min_micros may be 0", () => {
        expect(deposits("refund_min_micros = 0").deposits.refund_min_micros).toBe(0);
        expect(() => deposits("refund_min_micros = -1")).toThrow(/deposits.refund_min_micros/);
    });
});

describe("readSecrets for deposits", () => {
    const disabled = () => parseSettings(`${SOLANA}\n[deposits]\nenabled = false`, "t");

    it("deposit seed required while enabled", () => {
        const missing = validEnv({ BUGNET_DEPOSIT_SEED: undefined });
        expect(() => readSecrets(missing, settings())).toThrow(ConfigError);
        expect(() => readSecrets(missing, settings())).toThrow("BUGNET_DEPOSIT_SEED must be set");
        expect(() => readSecrets(validEnv({ BUGNET_DEPOSIT_SEED: "abc" }), settings())).toThrow(
            "BUGNET_DEPOSIT_SEED must be standard base64 of exactly 32 bytes",
        );
        expect(readSecrets(validEnv(), settings()).depositSeed?.equals(DEPOSIT_SEED)).toBe(true);
    });

    it("deposit seed optional while disabled", () => {
        const s = readSecrets(validEnv({ BUGNET_DEPOSIT_SEED: undefined }), disabled());
        expect(s.depositSeed).toBeNull();
        expect(s.depositSeedPrevious).toBeNull();
        expect(readSecrets(validEnv(), disabled()).depositSeed?.equals(DEPOSIT_SEED)).toBe(true);
        expect(() => readSecrets(validEnv({ BUGNET_DEPOSIT_SEED: "abc" }), disabled())).toThrow(
            "BUGNET_DEPOSIT_SEED must be standard base64 of exactly 32 bytes",
        );
    });

    it("reads the previous seed only when it is set", () => {
        const previous = Buffer.alloc(32, 4);
        const s = readSecrets(
            validEnv({ BUGNET_DEPOSIT_SEED_PREVIOUS: previous.toString("base64") }),
            settings(),
        );
        expect(s.depositSeedPrevious?.equals(previous)).toBe(true);
        expect(readSecrets(validEnv({ BUGNET_DEPOSIT_SEED_PREVIOUS: "" }), settings())).toEqual(
            expect.objectContaining({ depositSeedPrevious: null }),
        );
        expect(() =>
            readSecrets(validEnv({ BUGNET_DEPOSIT_SEED_PREVIOUS: "abc" }), settings()),
        ).toThrow("BUGNET_DEPOSIT_SEED_PREVIOUS must be standard base64 of exactly 32 bytes");
    });

    it("deposit seeds must differ", () => {
        const claim = CLAIM_KEY.toString("base64");
        const order = ORDER_SEED.toString("base64");
        const seed = DEPOSIT_SEED.toString("base64");
        const refused = (over: Record<string, string>, message: string) => {
            let text = "";
            try {
                readSecrets(validEnv(over), settings());
            } catch (e) {
                expect(e).toBeInstanceOf(ConfigError);
                text = (e as Error).message;
            }
            expect(text).toBe(message);
            for (const value of [claim, order, seed]) expect(text).not.toContain(value);
        };
        refused(
            { BUGNET_DEPOSIT_SEED: claim },
            "BUGNET_DEPOSIT_SEED must differ from BUGNET_CLAIM_KEY",
        );
        refused(
            { BUGNET_DEPOSIT_SEED: order },
            "BUGNET_DEPOSIT_SEED must differ from BUGNET_ORDER_PRIVATE_KEY",
        );
        refused(
            { BUGNET_DEPOSIT_SEED_PREVIOUS: seed },
            "BUGNET_DEPOSIT_SEED_PREVIOUS must differ from BUGNET_DEPOSIT_SEED",
        );
        refused(
            { BUGNET_DEPOSIT_SEED_PREVIOUS: order },
            "BUGNET_DEPOSIT_SEED_PREVIOUS must differ from BUGNET_ORDER_PRIVATE_KEY",
        );
        refused(
            { BUGNET_DEPOSIT_SEED_PREVIOUS: claim },
            "BUGNET_DEPOSIT_SEED_PREVIOUS must differ from BUGNET_CLAIM_KEY",
        );
    });
});
