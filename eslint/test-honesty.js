// Adapted from @interfere/landmines 0.3.1 under the MIT license, whose notice is in README.md

const testCallees = new Set(["test", "it"]);
const scopeCallees = new Set(["test", "it", "describe", "suite"]);
const sleepCallees = new Set(["test", "it", "beforeEach", "afterEach", "beforeAll", "afterAll"]);
const runNowCallees = new Set(["act", "waitFor", "then", "catch", "finally", "step"]);
const timerModules = new Set(["node:timers/promises", "timers/promises"]);
const idleStates = new Set(["networkidle", "networkidle0", "networkidle2"]);
const upperBounds = new Set(["toBeLessThan", "toBeLessThanOrEqual"]);
const negatedUpperBounds = new Set(["toBeGreaterThan", "toBeGreaterThanOrEqual"]);
const spyMatchers = new Set([
    "toHaveBeenCalled",
    "toHaveBeenCalledOnce",
    "toHaveBeenCalledTimes",
    "toHaveBeenCalledWith",
    "toHaveBeenCalledExactlyOnceWith",
    "toHaveBeenLastCalledWith",
    "toHaveBeenNthCalledWith",
    "toHaveReturned",
    "toHaveReturnedTimes",
    "toHaveReturnedWith",
    "toHaveLastReturnedWith",
    "toHaveNthReturnedWith",
    "toHaveResolved",
    "toHaveResolvedTimes",
    "toHaveResolvedWith",
    "toHaveLastResolvedWith",
    "toHaveNthResolvedWith",
]);
const clockCall = /^now(?:[A-Z_]|$)/u;
const supportName = /\.(?:test|spec|e2e|fixture|test-utils)\.[cm]?[jt]sx?$/u;
const supportDirectories = new Set(["test", "tests", "__tests__", "e2e"]);

function isFunction(node) {
    return (
        node?.type === "ArrowFunctionExpression" ||
        node?.type === "FunctionExpression" ||
        node?.type === "FunctionDeclaration"
    );
}

function unwrap(node) {
    let current = node;
    while (
        current?.type === "TSNonNullExpression" ||
        current?.type === "TSAsExpression" ||
        current?.type === "TSSatisfiesExpression" ||
        current?.type === "TSTypeAssertion" ||
        current?.type === "ChainExpression"
    ) {
        current = current.expression;
    }
    return current;
}

function propertyName(node) {
    if (node?.type !== "MemberExpression") return undefined;
    if (!node.computed && node.property.type === "Identifier") return node.property.name;
    if (node.computed && node.property.type === "Literal") return String(node.property.value);
    return undefined;
}

function isMember(node, object, property) {
    return (
        node?.type === "MemberExpression" &&
        node.object.type === "Identifier" &&
        node.object.name === object &&
        propertyName(node) === property
    );
}

function callRoot(node) {
    let current = node;
    for (;;) {
        if (current.type === "CallExpression") current = current.callee;
        else if (current.type === "MemberExpression") current = current.object;
        else if (current.type === "TaggedTemplateExpression") current = current.tag;
        else return current.type === "Identifier" ? current.name : undefined;
    }
}

function callbackKind(node) {
    const call = node.parent;
    if (node.type !== "ArrowFunctionExpression" && node.type !== "FunctionExpression") return;
    if (call?.type !== "CallExpression" || !call.arguments.includes(node)) return;
    return callRoot(call.callee);
}

function isTestCallback(node) {
    return testCallees.has(callbackKind(node) ?? "");
}

function isTableCallback(node) {
    const kind = callbackKind(node);
    if (kind !== "test" && kind !== "it" && kind !== "describe") return false;
    let current = node.parent;
    for (;;) {
        if (current.type === "MemberExpression") {
            const name = propertyName(current);
            if (name === "each" || name === "for") return true;
            current = current.object;
        } else if (current.type === "CallExpression") current = current.callee;
        else if (current.type === "TaggedTemplateExpression") current = current.tag;
        else return false;
    }
}

function enclosingCallback(node, names) {
    for (let current = node.parent; current; current = current.parent) {
        if (
            (current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression") &&
            current.parent.type === "CallExpression" &&
            names.has(callRoot(current.parent.callee) ?? "")
        ) {
            return current;
        }
    }
    return null;
}

function isExpectCall(node) {
    return (
        node?.type === "CallExpression" &&
        node.callee.type === "Identifier" &&
        node.callee.name === "expect"
    );
}

function isExpectRoot(node) {
    if (node.type !== "CallExpression") return false;
    if (isExpectCall(node)) return true;
    const { callee } = node;
    return (
        callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        callee.object.name === "expect" &&
        ["element", "poll", "soft"].includes(propertyName(callee) ?? "")
    );
}

function isExpectChain(node) {
    let current = node;
    for (;;) {
        if (isExpectRoot(current)) return true;
        if (current.type === "CallExpression") current = current.callee;
        else if (current.type === "MemberExpression") current = current.object;
        else return false;
    }
}

function fakedApis(call) {
    const [options] = call.arguments;
    if (options?.type !== "ObjectExpression") return "all";
    const toFake = options.properties.find(
        (property) =>
            property.type === "Property" &&
            !property.computed &&
            property.key.type === "Identifier" &&
            property.key.name === "toFake",
    );
    if (toFake?.value.type !== "ArrayExpression") return "all";
    return new Set(
        toFake.value.elements
            .filter((element) => element?.type === "Literal")
            .map((element) => String(element.value)),
    );
}

// Fake timers cover only the test or describe that starts them, and only the APIs they fake
function fakeTimers() {
    const owners = [];
    return {
        record(node) {
            const { callee } = node;
            const fake =
                isMember(callee, "vi", "useFakeTimers") ||
                isMember(callee, "jest", "useFakeTimers");
            if (!fake) return;
            owners.push({ owner: enclosingCallback(node, scopeCallees), apis: fakedApis(node) });
        },
        cover(node, api) {
            return owners.some(({ owner, apis }) => {
                if (apis !== "all" && !apis.has(api)) return false;
                if (owner === null) return true;
                for (let current = node.parent; current; current = current.parent) {
                    if (current === owner) return true;
                }
                return false;
            });
        },
    };
}

function clockApi(node) {
    const call = unwrap(node);
    if (call?.type !== "CallExpression" || propertyName(call.callee) !== "now") return undefined;
    if (isMember(call.callee, "Date", "now")) return "Date";
    if (isMember(call.callee, "performance", "now")) return "performance";
    return undefined;
}

function clockSubtraction(node) {
    const value = unwrap(node);
    if (value?.type !== "BinaryExpression" || value.operator !== "-") return undefined;
    return clockApi(value.left) ?? clockApi(value.right);
}

function elapsedClock(sourceCode, node) {
    const value = unwrap(node);
    const direct = clockSubtraction(value);
    if (direct) return direct;
    if (value?.type !== "Identifier") return undefined;
    const owner = enclosingCallback(value, testCallees);
    if (!owner) return undefined;
    for (let scope = sourceCode.getScope(value); scope; scope = scope.upper) {
        const variable = scope.set.get(value.name);
        if (!variable) continue;
        for (const { node: definition } of variable.defs) {
            if (definition.type !== "VariableDeclarator") continue;
            if (enclosingCallback(definition, testCallees) !== owner) continue;
            const api = clockSubtraction(definition.init);
            if (api) return api;
        }
        return undefined;
    }
    return undefined;
}

const noWallClockAssert = {
    meta: {
        type: "problem",
        docs: { description: "Disallow upper bounds on elapsed wall-clock time in tests" },
        schema: [],
        messages: {
            elapsed:
                "Use fake timers or assert the event order that proves the deadline fired, instead of bounding how long the call took on the wall clock.",
        },
    },
    create(context) {
        const timers = fakeTimers();
        const found = [];
        return {
            CallExpression(node) {
                timers.record(node);
                const matcher = node.callee;
                if (matcher.type !== "MemberExpression") return;
                let subject = matcher.object;
                const negated = propertyName(subject) === "not";
                if (negated) subject = subject.object;
                const bounds = negated ? negatedUpperBounds : upperBounds;
                if (!bounds.has(propertyName(matcher) ?? "") || !isExpectCall(subject)) return;
                const [value] = subject.arguments;
                const api = value && elapsedClock(context.sourceCode, value);
                if (api) found.push({ node, api });
            },
            "Program:exit"() {
                for (const { node, api } of found) {
                    if (!timers.cover(node, api)) context.report({ node, messageId: "elapsed" });
                }
            },
        };
    },
};

function timerBinding(sourceCode, node) {
    if (node.type === "MemberExpression") {
        const property = propertyName(node);
        const object = timerBinding(sourceCode, node.object);
        if (object === "namespace") {
            return property === "setTimeout" || property === "scheduler" ? property : undefined;
        }
        return object === "scheduler" && property === "wait" ? "setTimeout" : undefined;
    }
    if (node.type !== "Identifier") return undefined;
    for (let scope = sourceCode.getScope(node); scope; scope = scope.upper) {
        const definition = scope.set.get(node.name)?.defs[0];
        if (!definition) continue;
        const { node: imported, parent } = definition;
        if (parent?.type !== "ImportDeclaration" || !timerModules.has(parent.source.value)) {
            return undefined;
        }
        if (imported.type === "ImportSpecifier") {
            const name =
                imported.imported.type === "Identifier"
                    ? imported.imported.name
                    : imported.imported.value;
            return name === "setTimeout" || name === "scheduler" ? name : undefined;
        }
        const whole =
            imported.type === "ImportNamespaceSpecifier" ||
            imported.type === "ImportDefaultSpecifier";
        return whole ? "namespace" : undefined;
    }
    return node.name === "scheduler" ? "scheduler" : undefined;
}

function isGlobalSetTimeout(node) {
    return (
        (node.type === "Identifier" && node.name === "setTimeout") ||
        isMember(node, "globalThis", "setTimeout") ||
        isMember(node, "window", "setTimeout")
    );
}

function soleExpression(body) {
    if (body?.type !== "BlockStatement") return body;
    const [statement, ...rest] = body.body;
    return statement?.type === "ExpressionStatement" && rest.length === 0
        ? statement.expression
        : null;
}

function resolvesAfterTimeout(node) {
    const [executor] = node.arguments;
    if (executor?.type !== "ArrowFunctionExpression" && executor?.type !== "FunctionExpression") {
        return false;
    }
    const [resolve] = executor.params;
    if (resolve?.type !== "Identifier") return false;
    const call = soleExpression(executor.body);
    if (call?.type !== "CallExpression" || !isGlobalSetTimeout(call.callee)) return false;
    const [handler] = call.arguments;
    if (handler?.type === "Identifier") return handler.name === resolve.name;
    if (handler?.type !== "ArrowFunctionExpression" && handler?.type !== "FunctionExpression") {
        return false;
    }
    const settle = soleExpression(handler.body);
    return (
        settle?.type === "CallExpression" &&
        settle.callee.type === "Identifier" &&
        settle.callee.name === resolve.name
    );
}

function calleeName(node) {
    if (node.type === "Identifier") return node.name;
    return propertyName(node);
}

function inSleepBody(node) {
    let current = node.parent;
    while (current && !isFunction(current)) current = current.parent;
    const call = current?.parent;
    if (call?.type !== "CallExpression") return false;
    if (sleepCallees.has(callRoot(call.callee) ?? "")) return true;
    return runNowCallees.has(calleeName(call.callee) ?? "") && inSleepBody(call);
}

function returnedValue(node) {
    if (!isFunction(node)) return null;
    const { body } = node;
    if (body?.type !== "BlockStatement") return body ?? null;
    const last = body.body.at(-1);
    return last?.type === "ReturnStatement" ? last.argument : null;
}

function isIdleState(node) {
    return node?.type === "Literal" && idleStates.has(String(node.value));
}

function isTimedWait(node) {
    const name = propertyName(node.callee);
    return (
        name === "waitForTimeout" || (name === "waitForLoadState" && isIdleState(node.arguments[0]))
    );
}

const noFixedSleep = {
    meta: {
        type: "problem",
        docs: { description: "Disallow awaiting a fixed real-time sleep in a test or hook" },
        schema: [],
        messages: {
            sleep: "Use fake timers (vi.useFakeTimers with vi.advanceTimersByTime) or await the event or promise that signals the work is done, instead of sleeping for a fixed time.",
            timedWait:
                "Await the state you need (a web-first assertion, waitForResponse, waitForEvent or waitForFunction) instead of a timed or network-idle wait.",
        },
    },
    create(context) {
        const timers = fakeTimers();
        const helpers = new Map();
        const helperCalls = [];
        const sleeps = [];
        const timedWaits = [];

        function isSleep(node) {
            const value = unwrap(node);
            if (value?.type === "NewExpression") {
                return (
                    value.callee.type === "Identifier" &&
                    value.callee.name === "Promise" &&
                    resolvesAfterTimeout(value)
                );
            }
            if (value?.type !== "CallExpression") return false;
            return (
                timerBinding(context.sourceCode, value.callee) === "setTimeout" ||
                isMember(value.callee, "Bun", "sleep")
            );
        }

        function recordHelper(name, node) {
            const value = returnedValue(node);
            if (value) helpers.set(name, value);
        }

        return {
            CallExpression(node) {
                timers.record(node);
                if (isTimedWait(node)) timedWaits.push(node);
            },
            Property(node) {
                const key = node.key.type === "Identifier" ? node.key.name : undefined;
                if (!node.computed && key === "waitUntil" && isIdleState(node.value)) {
                    timedWaits.push(node);
                }
            },
            FunctionDeclaration(node) {
                if (node.id) recordHelper(node.id.name, node);
            },
            VariableDeclarator(node) {
                if (node.id.type === "Identifier") recordHelper(node.id.name, node.init);
            },
            AwaitExpression(node) {
                if (!inSleepBody(node)) return;
                const argument = unwrap(node.argument);
                if (isSleep(argument)) sleeps.push(node);
                else if (
                    argument?.type === "CallExpression" &&
                    argument.callee.type === "Identifier"
                ) {
                    helperCalls.push([node, argument.callee.name]);
                }
            },
            "Program:exit"() {
                for (const [node, name] of helperCalls) {
                    const value = helpers.get(name);
                    if (value && isSleep(value)) sleeps.push(node);
                }
                for (const node of sleeps) {
                    if (!timers.cover(node, "setTimeout")) {
                        context.report({ node, messageId: "sleep" });
                    }
                }
                for (const node of timedWaits) context.report({ node, messageId: "timedWait" });
            },
        };
    },
};

function memberPath(node) {
    const value = unwrap(node);
    if (value?.type === "Identifier") return [value.name];
    if (value?.type !== "MemberExpression") return null;
    const object = memberPath(value.object);
    return object && [...object, propertyName(value) ?? "[]"];
}

function readsRecorder(node) {
    const names = memberPath(node);
    if (!names || names.includes("current")) return false;
    const last = names.at(-1);
    return names.includes("mock") || (names.length > 1 && (last === "length" || last === "size"));
}

function polledValue(callback) {
    if (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression") {
        return null;
    }
    if (callback.body.type !== "BlockStatement") return callback.body;
    const [statement, ...rest] = callback.body.body;
    if (rest.length > 0) return null;
    if (statement?.type === "ReturnStatement") return statement.argument;
    return statement?.type === "ExpressionStatement" ? statement.expression : null;
}

function assertsRecorder(node) {
    const call = unwrap(node);
    if (call?.type !== "CallExpression" || call.callee.type !== "MemberExpression") return false;
    const matcher = propertyName(call.callee) ?? "";
    const object = call.callee.object;
    const subject = propertyName(object) === "not" ? object.object : object;
    if (!isExpectCall(subject)) return false;
    const [target] = subject.arguments;
    if (!target || target.type === "SpreadElement") return false;
    if (readsRecorder(target)) return true;
    const names = memberPath(target);
    return (
        names !== null &&
        !names.includes("current") &&
        (spyMatchers.has(matcher) || matcher === "toHaveLength")
    );
}

function pollsLength(node, value) {
    const parent = propertyName(node.parent) === "not" ? node.parent.parent : node.parent;
    const names = memberPath(value);
    const matcher = propertyName(parent) ?? "";
    return (
        (matcher === "toHaveLength" || spyMatchers.has(matcher)) &&
        names !== null &&
        !names.includes("current")
    );
}

function conditionReadsRecorder(node) {
    const pending = [node];
    while (pending.length > 0) {
        const current = unwrap(pending.pop());
        if (!current) continue;
        if (readsRecorder(current)) return true;
        if (current.type === "BinaryExpression" || current.type === "LogicalExpression") {
            pending.push(current.left, current.right);
        } else if (current.type === "UnaryExpression") pending.push(current.argument);
        else if (current.type === "SequenceExpression") pending.push(...current.expressions);
    }
    return false;
}

function isNode(value) {
    return typeof value === "object" && value !== null && typeof value.type === "string";
}

// Finds a node under root without entering nested functions, since their code runs later
function containsOutsideFunctions(root, predicate) {
    const pending = [root];
    while (pending.length > 0) {
        const node = pending.pop();
        if (predicate(node)) return true;
        if (node !== root && isFunction(node)) continue;
        for (const [key, value] of Object.entries(node)) {
            if (key === "parent") continue;
            if (Array.isArray(value)) pending.push(...value.filter(isNode));
            else if (isNode(value)) pending.push(value);
        }
    }
    return false;
}

function readsClock(node) {
    if (node.type === "NewExpression") {
        return (
            node.callee.type === "Identifier" &&
            node.callee.name === "Date" &&
            node.arguments.length === 0
        );
    }
    if (node.type !== "CallExpression") return false;
    const { callee } = node;
    if (callee.type === "Identifier") return clockCall.test(callee.name);
    return propertyName(callee) === "now";
}

function checksDeadline(body) {
    return containsOutsideFunctions(
        body,
        (node) =>
            (node.type === "IfStatement" || node.type === "ConditionalExpression") &&
            containsOutsideFunctions(node.test, readsClock),
    );
}

function clockLoop(node) {
    const timed =
        (node.test && containsOutsideFunctions(node.test, readsClock)) || checksDeadline(node.body);
    return (
        timed && containsOutsideFunctions(node.body, (child) => child.type === "AwaitExpression")
    );
}

function isTestSupportFile(filename) {
    const parts = filename.replaceAll("\\", "/").split("/");
    return (
        supportName.test(parts.at(-1) ?? "") ||
        parts.slice(0, -1).some((part) => supportDirectories.has(part))
    );
}

const noSpyPolling = {
    meta: {
        type: "problem",
        docs: {
            description: "Disallow polling spies, call recorders or a clock deadline in tests",
        },
        schema: [],
        messages: {
            poll: "Await a promise that the handler resolves when the call happens, or await the operation itself, instead of polling a spy or call recorder until a deadline.",
            clock: "Await a promise resolved where the state changes, or the event that announces it, instead of looping until a clock deadline.",
        },
    },
    create(context) {
        const support = isTestSupportFile(context.physicalFilename);

        function loop(node) {
            if (support && clockLoop(node)) context.report({ node, messageId: "clock" });
        }

        return {
            WhileStatement: loop,
            DoWhileStatement: loop,
            ForStatement: loop,
            CallExpression(node) {
                const poll = isMember(node.callee, "expect", "poll");
                const waitUntil = isMember(node.callee, "vi", "waitUntil");
                if (!poll && !waitUntil && !isMember(node.callee, "vi", "waitFor")) return;
                const [callback] = node.arguments;
                const value = callback && polledValue(callback);
                if (!value) return;
                let polled = readsRecorder(value);
                if (!polled && poll) polled = pollsLength(node, value);
                else if (!polled && waitUntil) polled = conditionReadsRecorder(value);
                else if (!polled) polled = assertsRecorder(value);
                if (polled) context.report({ node, messageId: "poll" });
            },
        };
    },
};

function conditionalInTest(node) {
    let conditional = false;
    let child = node;
    for (let parent = child.parent; parent; parent = parent.parent) {
        if (isTestCallback(parent)) return conditional;
        if (
            ((parent.type === "IfStatement" || parent.type === "ConditionalExpression") &&
                parent.test !== child) ||
            (parent.type === "SwitchStatement" && parent.discriminant !== child) ||
            (parent.type === "LogicalExpression" && parent.right === child) ||
            parent.type === "CatchClause"
        ) {
            conditional = true;
        }
        child = parent;
    }
    return false;
}

const noConditionalAssert = {
    meta: {
        type: "problem",
        docs: { description: "Disallow assertions behind a branch in a test" },
        schema: [],
        messages: {
            conditional:
                "Split the test or parametrize it so every case asserts unconditionally, since an assertion behind a branch passes silently when the branch is skipped.",
        },
    },
    create(context) {
        return {
            CallExpression(node) {
                if (isExpectRoot(node) && conditionalInTest(node)) {
                    context.report({ node, messageId: "conditional" });
                }
            },
        };
    },
};

function isAssertionArgument(node) {
    let child = node;
    for (let parent = child.parent; parent; parent = parent.parent) {
        if (
            parent.type === "CallExpression" &&
            parent.arguments.includes(child) &&
            isExpectChain(parent)
        ) {
            return true;
        }
        child = parent;
    }
    return false;
}

function insideTest(node) {
    for (let parent = node.parent; parent; parent = parent.parent) {
        if (isTestCallback(parent)) return true;
    }
    return false;
}

function readsCaseParameter(sourceCode, condition) {
    const [start, end] = condition.range;
    for (let scope = sourceCode.getScope(condition); scope; scope = scope.upper) {
        for (const variable of scope.variables) {
            const fromTable = variable.defs.some(
                ({ type, node }) => type === "Parameter" && isTableCallback(node),
            );
            if (!fromTable) continue;
            const read = variable.references.some(
                (reference) =>
                    reference.isRead() &&
                    reference.identifier.range[0] >= start &&
                    reference.identifier.range[1] <= end,
            );
            if (read) return true;
        }
    }
    return false;
}

const noBranchingExpected = {
    meta: {
        type: "problem",
        docs: { description: "Disallow choosing an expected value by branching on a table row" },
        schema: [],
        messages: {
            branch: "Put the expected value in the case table as its own column, or split the table, instead of branching on the row inside the test.",
        },
    },
    create(context) {
        function check(node) {
            const condition = node.type === "SwitchStatement" ? node.discriminant : node.test;
            if (
                insideTest(node) &&
                isAssertionArgument(node) &&
                readsCaseParameter(context.sourceCode, condition)
            ) {
                context.report({ node, messageId: "branch" });
            }
        }
        return { ConditionalExpression: check, IfStatement: check, SwitchStatement: check };
    },
};

function isEmptyValue(node) {
    return (
        (node.type === "Identifier" && node.name === "undefined") ||
        (node.type === "Literal" && node.value === null && !node.regex) ||
        (node.type === "UnaryExpression" &&
            node.operator === "void" &&
            node.argument.type === "Literal")
    );
}

function isEmptyHandler(node) {
    if (node?.type !== "ArrowFunctionExpression" && node?.type !== "FunctionExpression") {
        return false;
    }
    if (node.body.type === "BlockStatement") return node.body.body.length === 0;
    return isEmptyValue(node.body);
}

function swallowsRejection(node) {
    const method = propertyName(node.callee);
    return (
        (method === "catch" && isEmptyHandler(node.arguments[0])) ||
        (method === "then" && isEmptyHandler(node.arguments[1]))
    );
}

function chainedCall(node) {
    const { parent } = node;
    if (parent?.type === "ChainExpression") return parent;
    if (parent?.type !== "MemberExpression" || parent.object !== node) return undefined;
    const call = parent.parent;
    const chained =
        call.type === "CallExpression" &&
        call.callee === parent &&
        ["catch", "finally", "then"].includes(propertyName(parent) ?? "");
    return chained ? call : undefined;
}

function isDiscarded(node) {
    let current = node;
    for (let next = chainedCall(current); next; next = chainedCall(current)) current = next;
    const { parent } = current;
    return (
        parent?.type === "ExpressionStatement" ||
        (parent?.type === "UnaryExpression" && parent.operator === "void")
    );
}

const noEmptyCatch = {
    meta: {
        type: "problem",
        docs: { description: "Disallow an empty rejection handler on a discarded promise" },
        schema: [],
        messages: {
            empty: "Handle or log the rejection, or disable this line with a reason that says why the failure does not matter.",
        },
    },
    create(context) {
        return {
            CallExpression(node) {
                if (swallowsRejection(node) && isDiscarded(node)) {
                    context.report({ node, messageId: "empty" });
                }
            },
        };
    },
};

const sources = "{js,mjs,cjs,jsx,ts,mts,cts,tsx}";

export const testFiles = [
    `**/*.{test,spec}.${sources}`,
    `**/{test,tests,__tests__,e2e,testing}/**/*.${sources}`,
];

const plugin = {
    meta: { name: "test-honesty", version: "1.0.0" },
    rules: {
        "no-wall-clock-assert": noWallClockAssert,
        "no-fixed-sleep": noFixedSleep,
        "no-spy-polling": noSpyPolling,
        "no-conditional-assert": noConditionalAssert,
        "no-branching-expected": noBranchingExpected,
        "no-empty-catch": noEmptyCatch,
    },
    configs: {},
};

plugin.configs.recommended = [
    {
        name: "test-honesty/tests",
        files: testFiles,
        plugins: { "test-honesty": plugin },
        rules: {
            "test-honesty/no-wall-clock-assert": "error",
            "test-honesty/no-fixed-sleep": "error",
            "test-honesty/no-spy-polling": "error",
            "test-honesty/no-conditional-assert": "error",
            "test-honesty/no-branching-expected": "error",
        },
    },
    {
        name: "test-honesty/everywhere",
        plugins: { "test-honesty": plugin },
        rules: { "test-honesty/no-empty-catch": "error" },
    },
];

export default plugin;
