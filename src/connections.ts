/**
 * Portable provider connections and account-wide spending permissions.
 *
 * The host authenticates the principal and keeps the secret in its vault.
 * Apps receive descriptions and answers, never credentials. A login identity
 * alone is not a spending permission. Persistence must serialize each owner's
 * transaction across processes (a DB row/advisory lock, never a process mutex).
 */
export type ConnectionOrigin = { appId: string; appName: string; connectedAt: string };
export type ProviderConnection = {
  id: string;
  provider: string;
  label: string;
  keyHint: string;
  origin: ConnectionOrigin;
  active: boolean;
};

/** Zero stops calls. Missing monetary cap does not imply a known provider balance. */
export type ConnectionLimits = { tokens: number; microUsd: number | null };
export type ConnectionGrant = {
  connectionId: string;
  appId: string;
  appName: string;
  models: string[];
  limits: ConnectionLimits;
  enabled: boolean;
};

export type ConnectionReservation = {
  requestId: string;
  appId: string;
  connectionId: string;
  model: string;
  at: string;
  period: string;
  reservedTokens: number;
  reservedMicroUsd: number | null;
  tokens: number;
  microUsd: number | null;
  state: "reserved" | "settled" | "uncertain" | "cancelled";
};

export type ConnectionAccount = {
  connections: ProviderConnection[];
  /** An account-wide ceiling, shared by every app and connection. */
  limits: ConnectionLimits;
  grants: ConnectionGrant[];
  reservations: ConnectionReservation[];
};

export interface ConnectionStore {
  /** Commit the changed state atomically, or roll it back if `change` throws. */
  transaction<T>(
    ownerId: string,
    change: (account: ConnectionAccount) => T | Promise<T>,
  ): Promise<T>;
}

/** Owner-session operations. The HTTP adapter must never expose these to an inference token. */
export async function setConnectionGrant(
  store: ConnectionStore,
  ownerId: string,
  grant: ConnectionGrant,
): Promise<void> {
  if (
    !ownerId ||
    !grant.appId ||
    !grant.appName.trim() ||
    !validLimits(grant.limits) ||
    !grant.models.length ||
    grant.models.length > 200 ||
    grant.models.some((model) => !model.trim() || model.length > 200)
  )
    throw new Error("Invalid app permission");
  await store.transaction(ownerId, (account) => {
    if (!account.connections.some((c) => c.id === grant.connectionId && c.active))
      throw new Error("Connection unavailable");
    const index = account.grants.findIndex(
      (g) => g.appId === grant.appId && g.connectionId === grant.connectionId,
    );
    const saved = { ...grant, models: [...new Set(grant.models)], limits: { ...grant.limits } };
    if (index < 0) account.grants.push(saved);
    else account.grants[index] = saved;
  });
}

export async function setConnectionLimits(
  store: ConnectionStore,
  ownerId: string,
  limits: ConnectionLimits,
): Promise<void> {
  if (!ownerId || !validLimits(limits)) throw new Error("Invalid account limit");
  await store.transaction(ownerId, (account) => {
    account.limits = { ...limits };
  });
}

/** Stops new calls everywhere. In-flight/uncertain charges remain accounted for. */
export async function revokeConnection(
  store: ConnectionStore,
  ownerId: string,
  connectionId: string,
): Promise<void> {
  await store.transaction(ownerId, (account) => {
    const connection = account.connections.find((c) => c.id === connectionId);
    if (connection) connection.active = false;
    for (const grant of account.grants)
      if (grant.connectionId === connectionId) grant.enabled = false;
  });
}

export type ConnectionPrincipal = { ownerId: string; appId: string };
export type ReservationResult =
  | { ok: true; reservation: ConnectionReservation }
  | {
      ok: false;
      reason:
        | "connection-unavailable"
        | "permission-required"
        | "model-not-allowed"
        | "limit-reached"
        | "price-unknown"
        | "duplicate-request";
    };

function amount(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}
function validLimits(limits: ConnectionLimits): boolean {
  return amount(limits.tokens) && (limits.microUsd === null || amount(limits.microUsd));
}

export function connectionPeriod(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

/** A price is explicitly supplied by the host from a verified provider rate. Never guess zero. */
export function reservationCost(input: {
  inputTokens: number;
  outputTokens: number;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
}): number {
  if (
    !amount(input.inputTokens) ||
    !amount(input.outputTokens) ||
    !Number.isFinite(input.inputUsdPerMillion) ||
    input.inputUsdPerMillion < 0 ||
    !Number.isFinite(input.outputUsdPerMillion) ||
    input.outputUsdPerMillion < 0
  )
    throw new Error("Invalid provider price or token ceiling");
  const cost = Math.ceil(
    input.inputTokens * input.inputUsdPerMillion + input.outputTokens * input.outputUsdPerMillion,
  );
  if (!amount(cost)) throw new Error("Cost exceeds the supported range");
  return cost;
}

export function connectionUsage(rows: readonly ConnectionReservation[]): {
  tokens: number;
  microUsd: number | null;
  calls: number;
  pending: number;
} {
  const counted = rows.filter((r) => r.state !== "cancelled");
  return {
    tokens: counted.reduce((sum, r) => sum + r.tokens, 0),
    microUsd: counted.some((r) => r.microUsd === null)
      ? null
      : counted.reduce((sum, r) => sum + (r.microUsd ?? 0), 0),
    calls: counted.length,
    pending: counted.filter((r) => r.state === "reserved" || r.state === "uncertain").length,
  };
}

function room(
  limits: ConnectionLimits,
  rows: ConnectionReservation[],
  tokens: number,
  cost: number | null,
): "limit-reached" | "price-unknown" | null {
  if (!validLimits(limits)) return "limit-reached";
  const usage = connectionUsage(rows);
  if (usage.tokens + tokens > limits.tokens) return "limit-reached";
  if (limits.microUsd !== null) {
    if (cost === null || usage.microUsd === null) return "price-unknown";
    if (usage.microUsd + cost > limits.microUsd) return "limit-reached";
  }
  return null;
}

/**
 * Reserve BEFORE a vendor request. Token/cost ceilings come from the trusted
 * gateway's bounded request, not from numbers a downstream app reports.
 */
export async function reserveConnection(
  store: ConnectionStore,
  principal: ConnectionPrincipal,
  input: {
    connectionId: string;
    model: string;
    requestId: string;
    maxTokens: number;
    maxMicroUsd: number | null;
    now?: Date;
  },
): Promise<ReservationResult> {
  if (
    !principal.ownerId ||
    !principal.appId ||
    !input.requestId ||
    input.requestId.length > 200 ||
    !amount(input.maxTokens) ||
    input.maxTokens === 0 ||
    (input.maxMicroUsd !== null && !amount(input.maxMicroUsd))
  )
    throw new Error("Invalid reservation");
  const now = input.now ?? new Date();
  const period = connectionPeriod(now);
  return store.transaction(principal.ownerId, (account) => {
    if (!account.connections.some((c) => c.id === input.connectionId && c.active))
      return { ok: false, reason: "connection-unavailable" };
    const grant = account.grants.find(
      (g) => g.appId === principal.appId && g.connectionId === input.connectionId && g.enabled,
    );
    if (!grant) return { ok: false, reason: "permission-required" };
    if (!grant.models.includes(input.model)) return { ok: false, reason: "model-not-allowed" };
    // A repeated HTTP request never repeats the paid model call, even after
    // the first request settled or crossed a monthly boundary.
    if (
      account.reservations.some(
        (r) => r.appId === principal.appId && r.requestId === input.requestId,
      )
    )
      return { ok: false, reason: "duplicate-request" };
    const rows = account.reservations.filter(
      (r) => r.period === period || r.state === "reserved" || r.state === "uncertain",
    );
    const why =
      room(account.limits, rows, input.maxTokens, input.maxMicroUsd) ??
      room(
        grant.limits,
        rows.filter((r) => r.appId === principal.appId && r.connectionId === input.connectionId),
        input.maxTokens,
        input.maxMicroUsd,
      );
    if (why) return { ok: false, reason: why };
    const reservation: ConnectionReservation = {
      requestId: input.requestId,
      appId: principal.appId,
      connectionId: input.connectionId,
      model: input.model,
      at: now.toISOString(),
      period,
      reservedTokens: input.maxTokens,
      reservedMicroUsd: input.maxMicroUsd,
      tokens: input.maxTokens,
      microUsd: input.maxMicroUsd,
      state: "reserved",
    };
    account.reservations.push(reservation);
    return { ok: true, reservation: { ...reservation } };
  });
}

/** Trusted provider receipt only. A timeout is uncertain, never a free call. */
export async function settleConnection(
  store: ConnectionStore,
  principal: ConnectionPrincipal,
  requestId: string,
  receipt: {
    /** Use only when the host knows no request left for the provider. */
    notSent?: boolean;
    tokens?: number;
    microUsd?: number;
  },
): Promise<void> {
  if (
    (receipt.tokens !== undefined && !amount(receipt.tokens)) ||
    (receipt.microUsd !== undefined && !amount(receipt.microUsd))
  )
    throw new Error("Invalid provider receipt");
  await store.transaction(principal.ownerId, (account) => {
    const row = account.reservations.find(
      (r) => r.appId === principal.appId && r.requestId === requestId,
    );
    if (!row || row.state !== "reserved") return;
    if (receipt.notSent) {
      row.state = "cancelled";
      row.tokens = 0;
      row.microUsd = 0;
      return;
    }
    if (
      receipt.tokens === undefined ||
      (row.reservedMicroUsd !== null && receipt.microUsd === undefined)
    ) {
      row.state = "uncertain";
      return;
    }
    // An overrun reveals an invalid ceiling. Keep the larger bill, so the
    // next call is stopped rather than hiding the provider's actual charge.
    row.tokens = receipt.tokens;
    row.microUsd = receipt.microUsd ?? null;
    row.state = "settled";
  });
}

/** App-scoped discovery: origin is visible; another app's grants and activity are not. */
export async function discoverConnections(
  store: ConnectionStore,
  principal: ConnectionPrincipal,
): Promise<Array<ProviderConnection & { permission: ConnectionGrant | null }>> {
  return store.transaction(principal.ownerId, (account) =>
    account.connections
      .filter((c) => c.active)
      .map((c) => ({
        id: c.id,
        provider: c.provider,
        label: c.label,
        keyHint: c.keyHint,
        active: c.active,
        origin: {
          appId: c.origin.appId,
          appName: c.origin.appName,
          connectedAt: c.origin.connectedAt,
        },
        permission: (() => {
          const g = account.grants.find(
            (g) => g.appId === principal.appId && g.connectionId === c.id,
          );
          return g
            ? {
                connectionId: g.connectionId,
                appId: g.appId,
                appName: g.appName,
                enabled: g.enabled,
                limits: { tokens: g.limits.tokens, microUsd: g.limits.microUsd },
                models: [...g.models],
              }
            : null;
        })(),
      })),
  );
}
