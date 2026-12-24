import type { PosApi } from "../api";
import { describeError, PosError, toPosError } from "../api";
import type { Receipt, SalePayload } from "../types";
import { listOutbox, markConflict, markSynced, saveCatalogue, updateOutboxItem, kvGet, type PosDatabase, type OutboxItem } from "./db";

export interface SyncOptions {
  /** Also retry items that previously came back as conflicts (manual retry). */
  includeConflicts?: boolean;
  /**
   * Demo/test hook: called after the server has answered. Returning true throws the answer away,
   * exactly as if the phone lost signal between the server committing and the reply arriving.
   */
  dropResponse?: (payload: SalePayload) => boolean;
  /** Refresh the catalogue from the server after a successful upload (default true). */
  refreshCatalogue?: boolean;
}

export interface SyncResult {
  synced: number;
  replayed: number;
  conflicts: number;
  remaining: number;
  networkFailed: boolean;
  /** Uploads stopped because the sign-in is missing or expired; sales stay queued. */
  authFailed: boolean;
}

/** Errors that say nothing about the sale itself: keep it queued and try again later. */
const RETRYABLE = new Set(["NOT_SIGNED_IN", "SESSION_EXPIRED", "NO_SHOP_ACCESS", "UNKNOWN"]);
export function isRetryable(code: string, network: boolean) {
  return network || RETRYABLE.has(code) || code.startsWith("DB_");
}

let running: Promise<SyncResult> | null = null;

/** Upload queued sales in the order they were made. Safe to call repeatedly; runs one at a time. */
export function syncOutbox(db: PosDatabase, api: PosApi, opts: SyncOptions = {}): Promise<SyncResult> {
  if (running) return running;
  running = doSync(db, api, opts).finally(() => {
    running = null;
  });
  return running;
}

async function doSync(db: PosDatabase, api: PosApi, opts: SyncOptions): Promise<SyncResult> {
  const result: SyncResult = { synced: 0, replayed: 0, conflicts: 0, remaining: 0, networkFailed: false, authFailed: false };
  const items = await listOutbox(db);
  for (const item of items) {
    if (item.status === "conflict" && !opts.includeConflicts) continue;
    try {
      const server = await api.completeSale(item.payload);
      if (opts.dropResponse?.(item.payload)) {
        throw new PosError("NETWORK", { message: "Reply lost (simulated)" }, true);
      }
      await markSynced(db, item.client_sale_id, server);
      result.synced++;
      if (server.replayed) result.replayed++;
    } catch (e) {
      const err = toPosError(e);
      if (isRetryable(err.code, err.network)) {
        // Outcome unknown: keep it queued. The same client_sale_id makes the next attempt safe.
        await updateOutboxItem(db, { ...item, attempts: item.attempts + 1, last_attempt_at: new Date().toISOString(),
          last_error: { code: err.code, detail: err.detail, message: describeError(err) } });
        if (err.network) result.networkFailed = true;
        else result.authFailed = true;
        break;
      }
      await markConflict(db, item.client_sale_id, err, describeError(err));
      result.conflicts++;
    }
  }
  const after = await listOutbox(db);
  result.remaining = after.length;
  if (result.synced > 0 && opts.refreshCatalogue !== false && !result.networkFailed) {
    try {
      const profile = await kvGet<{ email: string }>(db, "profile");
      await saveCatalogue(db, await api.getCatalogue(), profile?.email);
    } catch {
      /* catalogue refresh is best-effort */
    }
  }
  return result;
}

/** Owner decision: submit the queued sale exactly as printed on its receipt (price and conversion kept). */
export async function acceptAsRecorded(db: PosDatabase, item: OutboxItem) {
  await updateOutboxItem(db, { ...item, status: "pending", payload: { ...item.payload, accept_recorded: true } });
}

export type { Receipt };
