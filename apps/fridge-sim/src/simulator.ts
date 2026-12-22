import type { CloudClient, Delivery } from "./cloud";
import type { Fleet } from "./domain/fleet";
import { openFleet, type MachineRecord } from "./record";
import type { MachineStore } from "./store";

const DELIVERY_BATCH = 5;
const DELIVERY_LEASE_MS = 30_000; // longer than a full batch of timeouts
const MAX_BACKOFF_MS = 30_000;
const QUICK_RETRIES = 3;
const MAX_LOG = 25;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The machines, as seen by request handlers. Nothing runs between requests: each call loads a
 * machine, brings it up to the current time, applies the change and saves it in one transaction.
 * `defer` runs work after the response was sent (webhook delivery).
 */
export class Simulator {
  constructor(
    readonly store: MachineStore,
    readonly cloud: CloudClient,
    private readonly defer: (task: () => Promise<void>) => void,
  ) {}

  /** Changes one machine, then delivers the webhooks that caused (after the response). */
  async change<T>(machineId: string, action: (fleet: Fleet, record: MachineRecord) => T): Promise<T> {
    const result = await this.apply(machineId, action);
    this.defer(() => this.deliver(machineId));
    return result;
  }

  /** All machines as of now. */
  async list(): Promise<MachineRecord[]> {
    const records = await this.store.list();
    for (const record of records) if (needsAttention(record)) await this.change(record.machine.id, () => {});
    return records.map(asOfNow);
  }

  async reset(): Promise<void> {
    await this.store.reset();
    this.defer(async () => {
      const records = await this.store.list();
      await Promise.all(records.map((r) => this.deliver(r.machine.id)));
    });
  }

  /**
   * Applies what time changed (expired holds, cooling) and sends what is waiting, right away.
   * For the live stream, whose response stays open for minutes: `defer` would wait for its end.
   */
  async catchUp(machineId: string): Promise<void> {
    await this.apply(machineId, () => {});
    await this.deliver(machineId);
  }

  private apply<T>(machineId: string, action: (fleet: Fleet, record: MachineRecord) => T): Promise<T> {
    return this.store.update(machineId, (record) => {
      const fleet = openFleet(record);
      fleet.settle();
      return action(fleet, record);
    });
  }

  /**
   * Sends a machine's queued webhooks in order. A short lease makes sure only one request
   * delivers at a time, so events can't overtake each other.
   */
  async deliver(machineId: string): Promise<void> {
    let failures = 0;
    while (failures < QUICK_RETRIES) {
      const batch = await this.store.update(machineId, (record) => {
        const now = Date.now();
        if (!outboxDue(record, now)) return [];
        record.deliveringUntil = now + DELIVERY_LEASE_MS;
        return record.outbox.slice(0, DELIVERY_BATCH).map((o) => o.event);
      });
      if (batch.length === 0) return;

      const results: { id: string; delivery: Delivery }[] = [];
      for (const event of batch) {
        const delivery = await this.cloud.deliver(event);
        results.push({ id: event.id, delivery });
        if (!delivery.ok && !delivery.permanent) break; // keep order: nothing overtakes a failed event
      }

      const waitMs = await this.store.update(machineId, (record) => {
        record.deliveringUntil = 0;
        return results.reduce((wait, { id, delivery }) => Math.max(wait, recordDelivery(record, id, delivery)), 0);
      });
      if (waitMs > 0) {
        failures += 1;
        if (failures < QUICK_RETRIES) await sleep(waitMs + 50);
      }
    }
  }
}

function outboxDue(record: MachineRecord, now: number): boolean {
  const next = record.outbox[0];
  return Boolean(next && next.nextAttemptAt <= now && record.deliveringUntil <= now);
}

/** True when the machine is behind the current time or has webhooks to send. */
export function needsAttention(record: MachineRecord, now = Date.now()): boolean {
  return openFleet(record).needsSettling(record.machine.id, now) || outboxDue(record, now);
}

/** A copy brought up to the current time, for display. Not saved. */
export function asOfNow(record: MachineRecord): MachineRecord {
  const copy = structuredClone(record);
  const outbox = copy.outbox.slice();
  openFleet(copy).settle();
  return { ...copy, outbox };
}

/** Returns how long to wait before retrying, or 0 when the event is done with. */
function recordDelivery(record: MachineRecord, eventId: string, delivery: Delivery): number {
  record.cloudReachable = delivery.reachable;
  const item = record.outbox.find((o) => o.event.id === eventId);
  if (!item) return 0; // the machine was reset meanwhile
  item.attempts += 1;
  const done = delivery.ok || delivery.permanent;
  const waitMs = done ? 0 : Math.min(MAX_BACKOFF_MS, 500 * 2 ** item.attempts);
  if (done) record.outbox = record.outbox.filter((o) => o !== item);
  else item.nextAttemptAt = Date.now() + waitMs;

  // Routine status updates are noisy; only log them when something went wrong.
  if (!(item.event.type === "machine.status" && delivery.ok)) {
    record.webhookLog.push({
      id: item.event.id,
      type: item.event.type,
      machineId: item.event.machineId,
      status: delivery.ok ? "delivered" : done ? "dropped" : "retrying",
      attempts: item.attempts,
      at: new Date().toISOString(),
      detail: delivery.detail,
    });
    record.webhookLog = record.webhookLog.slice(-MAX_LOG);
  }
  return waitMs;
}
