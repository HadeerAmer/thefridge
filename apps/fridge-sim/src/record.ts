import type { MachineEvent } from "@thefridge/shared/contracts";
import { Fleet } from "./domain/fleet";
import type { MachineState, VendRecord } from "./domain/types";
import type { ScanSession } from "./touchscreen";

export type WebhookLogEntry = {
  id: string;
  type: MachineEvent["type"];
  machineId: string;
  status: "delivered" | "retrying" | "dropped";
  attempts: number;
  at: string;
  detail: string | null;
};

export type Outgoing = { event: MachineEvent; attempts: number; nextAttemptAt: number };

/** Everything one machine remembers. Stored as one document, so each change is atomic. */
export type MachineRecord = {
  machine: MachineState;
  vends: VendRecord[];
  /** Latest scan on the touchscreen. */
  session: ScanSession | null;
  /** Webhooks waiting to reach the cloud, in order. */
  outbox: Outgoing[];
  webhookLog: WebhookLogEntry[];
  cloudReachable: boolean;
  /** While in the future, one request is busy delivering this machine's outbox. */
  deliveringUntil: number;
};

const MAX_OUTBOX = 200;

/** Runs the machine rules on a record; the events they raise land in its outbox. */
export function openFleet(record: MachineRecord): Fleet {
  const fleet = new Fleet({ version: 1, machines: [record.machine], vends: record.vends }, () => {});
  fleet.on("machineEvent", (event) => {
    record.outbox.push({ event, attempts: 0, nextAttemptAt: 0 });
    if (record.outbox.length > MAX_OUTBOX) record.outbox.splice(0, record.outbox.length - MAX_OUTBOX);
  });
  return fleet;
}

/** Day-one shelves for every machine, each announcing itself to the cloud. */
export function freshRecords(): MachineRecord[] {
  return Fleet.fresh().machines.map((machine) => {
    const record: MachineRecord = {
      machine,
      vends: [],
      session: null,
      outbox: [],
      webhookLog: [],
      cloudReachable: false,
      deliveringUntil: 0,
    };
    openFleet(record).announce();
    return record;
  });
}
