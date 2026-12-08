import { test } from "node:test";
import assert from "node:assert/strict";

test("discovery projects only public fields even when a vault adapter passes extra properties", async () => {
  const { store, state } = setup();
  state.connections[0].sealedKey = "private-vault-data";
  state.connections[0].origin.internal = "private-origin-data";
  assert.doesNotMatch(
    JSON.stringify(await discoverConnections(store, identity)),
    /private-|sealedKey|internal/,
  );
});
import {
  reserveConnection,
  settleConnection,
  discoverConnections,
  connectionUsage,
  setConnectionGrant,
  revokeConnection,
} from "../dist/connections.js";

const identity = { ownerId: "identity-a", appId: "app-a" };
const setup = () => {
  const state = {
    connections: [
      {
        id: "key-a",
        provider: "provider",
        label: "Provider",
        keyHint: "…hint",
        origin: { appId: "origin", appName: "Origin app", connectedAt: "2026-12-01" },
        active: true,
      },
    ],
    limits: { tokens: 100, microUsd: 100 },
    grants: [
      {
        connectionId: "key-a",
        appId: "app-a",
        appName: "App A",
        models: ["test-model"],
        limits: { tokens: 100, microUsd: 100 },
        enabled: true,
      },
    ],
    reservations: [],
  };
  let queue = Promise.resolve();
  const store = {
    transaction(owner, fn) {
      const result = queue.then(() => {
        if (owner !== identity.ownerId)
          return fn({
            connections: [],
            grants: [],
            limits: { tokens: 0, microUsd: 0 },
            reservations: [],
          });
        return fn(state);
      });
      queue = result.catch(() => {});
      return result;
    },
  };
  return { state, store };
};
const request = (id, extra = {}) => ({
  connectionId: "key-a",
  model: "test-model",
  requestId: id,
  maxTokens: 60,
  maxMicroUsd: 60,
  now: new Date("2026-12-08"),
  ...extra,
});

test("concurrent app calls share one hard account cap", async () => {
  const { store } = setup();
  const results = await Promise.all([
    reserveConnection(store, identity, request("a")),
    reserveConnection(store, identity, request("b")),
  ]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.find((r) => !r.ok).reason, "limit-reached");
});

test("two separately approved apps still share the account's ceiling", async () => {
  const { store, state } = setup();
  state.grants.push({ ...state.grants[0], appId: "app-b", appName: "App B" });
  assert.equal((await reserveConnection(store, identity, request("a"))).ok, true);
  assert.equal(
    (await reserveConnection(store, { ...identity, appId: "app-b" }, request("b"))).reason,
    "limit-reached",
  );
});

test("discovery explains the origin but does not grant permission or cross identities", async () => {
  const { store } = setup();
  assert.equal(
    (await discoverConnections(store, { ...identity, appId: "app-b" }))[0].permission,
    null,
  );
  assert.equal((await discoverConnections(store, identity))[0].origin.appName, "Origin app");
  assert.deepEqual(
    await discoverConnections(store, { ...identity, ownerId: "separate-account" }),
    [],
  );
  assert.equal(
    (await reserveConnection(store, { ...identity, appId: "app-b" }, request("a"))).reason,
    "permission-required",
  );
});

test("a timeout retains its reservation, including across a month boundary", async () => {
  const { store, state } = setup();
  await reserveConnection(store, identity, request("a"));
  await settleConnection(store, identity, "a", {});
  assert.equal(state.reservations[0].state, "uncertain");
  assert.equal(
    (await reserveConnection(store, identity, request("b", { now: new Date("2027-01-01") })))
      .reason,
    "limit-reached",
  );
});

test("provider receipts release unused room exactly once, never by client claim", async () => {
  const { store, state } = setup();
  await reserveConnection(store, identity, request("a"));
  await settleConnection(store, identity, "a", { tokens: 10, microUsd: 10 });
  await settleConnection(store, identity, "a", { notSent: true });
  assert.equal(connectionUsage(state.reservations).tokens, 10);
  assert.equal(
    (await reserveConnection(store, identity, request("a"))).reason,
    "duplicate-request",
  );
  assert.equal((await reserveConnection(store, identity, request("b"))).ok, true);
});

test("unknown prices, revoked grants and unapproved models cannot spend", async () => {
  const { store, state } = setup();
  assert.equal(
    (await reserveConnection(store, identity, request("a", { maxMicroUsd: null }))).reason,
    "price-unknown",
  );
  assert.equal(
    (await reserveConnection(store, identity, request("a", { model: "other-model" }))).reason,
    "model-not-allowed",
  );
  state.grants[0].enabled = false;
  assert.equal(
    (await reserveConnection(store, identity, request("a"))).reason,
    "permission-required",
  );
});

test("owner approval is explicit and revocation preserves pending charges", async () => {
  const { store, state } = setup();
  await setConnectionGrant(store, identity.ownerId, {
    ...state.grants[0],
    appId: "app-b",
    appName: "App B",
  });
  const other = { ...identity, appId: "app-b" };
  assert.equal((await reserveConnection(store, other, request("a"))).ok, true);
  await revokeConnection(store, identity.ownerId, "key-a");
  assert.equal(
    (await reserveConnection(store, other, request("b"))).reason,
    "connection-unavailable",
  );
  assert.equal(connectionUsage(state.reservations).tokens, 60);
});
