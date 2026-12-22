import { randomUUID } from "node:crypto";
import type { RedeemResponse, VendResult } from "@thefridge/shared/contracts";
import { notFound } from "./domain/errors";
import type { VendRecord } from "./domain/types";
import type { Simulator } from "./simulator";

/**
 * The machine's customer-facing flow: scan a pickup QR → (pay if due) → dispense.
 * Each machine remembers its latest scan; every step is saved so any screen can follow along.
 */

export type ScanSession = {
  id: string;
  machineId: string;
  code: string;
  status: "verifying" | "awaiting_payment" | "paying" | "vending" | "completed" | "rejected" | "cancelled";
  message: string;
  order: RedeemResponse | null;
  vend: VendResult | null;
  createdAt: string;
  updatedAt: string;
};

const DISPENSE_MS = 1400;
const formatEgp = (cents: number) => `EGP ${(cents / 100).toLocaleString("en-EG")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const messageOf = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

export class Touchscreen {
  constructor(private readonly sim: Simulator) {}

  async scan(machineId: string, rawCode: string): Promise<ScanSession> {
    const now = new Date().toISOString();
    const session: ScanSession = {
      // The id names its machine, so later calls know where to look.
      id: `${machineId}~${randomUUID().slice(0, 8)}`,
      machineId,
      code: rawCode.trim().toUpperCase(),
      status: "verifying",
      message: "Checking your code…",
      order: null,
      vend: null,
      createdAt: now,
      updatedAt: now,
    };
    const started = await this.sim.change(machineId, (fleet, record) => {
      const machine = fleet.machine(machineId);
      const selling = machine.status === "online" && !machine.salesLocked;
      record.session = selling
        ? session
        : { ...session, status: "rejected", message: "Sorry — this fridge is not selling right now." };
      return record.session;
    });
    if (started.status === "rejected") return started;

    try {
      const order = await this.sim.cloud.redeem(machineId, session.code);
      if (order.amountDueCents > 0) {
        return await this.save(session, {
          order,
          status: "awaiting_payment",
          message: `${formatEgp(order.amountDueCents)} to pay · tap your card`,
        });
      }
      return await this.dispense({ ...session, order });
    } catch (error) {
      return this.save(session, { status: "rejected", message: messageOf(error, "Code not accepted") });
    }
  }

  async pay(sessionId: string, method: "card" | "cash"): Promise<ScanSession> {
    const machineId = machineOf(sessionId);
    // Claiming the session first means a double tap can't charge twice.
    const { session, claimed } = await this.sim.change(machineId, (_fleet, record) => {
      const current = record.session;
      if (current?.id !== sessionId) throw notFound(`Session ${sessionId}`);
      if (current.status !== "awaiting_payment" || !current.order) return { session: current, claimed: false };
      record.session = {
        ...current,
        status: "paying",
        message: method === "card" ? "Approving card…" : "Counting cash…",
        updatedAt: new Date().toISOString(),
      };
      return { session: record.session, claimed: true };
    });
    if (!claimed) return session;

    const payment = { method, amountCents: session.order!.amountDueCents, reference: `pos_${randomUUID().slice(0, 8)}` };
    try {
      await this.sim.cloud.reportPayment(machineId, session.order!.orderId, payment);
      return await this.dispense(session, payment);
    } catch (error) {
      return this.save(session, { status: "rejected", message: messageOf(error, "Payment failed") });
    }
  }

  async cancel(sessionId: string): Promise<ScanSession> {
    return this.sim.change(machineOf(sessionId), (_fleet, record) => {
      const current = record.session;
      if (current?.id !== sessionId) throw notFound(`Session ${sessionId}`);
      if (current.status === "awaiting_payment") {
        record.session = {
          ...current,
          status: "cancelled",
          message: "Cancelled — your reservation is still held.",
          updatedAt: new Date().toISOString(),
        };
      }
      return record.session!;
    });
  }

  private async dispense(session: ScanSession, payment?: VendRecord["payment"]): Promise<ScanSession> {
    const order = session.order!;
    const names = order.items.map((i) => `${i.qty > 1 ? `${i.qty}× ` : ""}${i.name}`).join(", ");
    await this.save(session, { order, status: "vending", message: `Dropping ${names}…` });
    await sleep(DISPENSE_MS);

    const who = order.customerName ? `, ${order.customerName.split(" ")[0]}` : "";
    return this.sim.change(session.machineId, (fleet, record) => {
      const vend = fleet.vendHold(session.machineId, order.holdId, {
        channel: order.purpose === "courier" ? "courier" : "app",
        payment,
      });
      const done: ScanSession = {
        ...session,
        vend,
        status: "completed",
        message: `Enjoy${who}! Always a good cal(l).`,
        updatedAt: new Date().toISOString(),
      };
      if (record.session?.id === session.id) record.session = done;
      return done;
    });
  }

  /** Saves progress, unless someone has scanned another code meanwhile. */
  private save(session: ScanSession, patch: Partial<ScanSession>): Promise<ScanSession> {
    return this.sim.change(session.machineId, (_fleet, record) => {
      const next = { ...session, ...patch, updatedAt: new Date().toISOString() };
      if (record.session?.id === session.id) record.session = next;
      return next;
    });
  }
}

function machineOf(sessionId: string): string {
  return sessionId.split("~")[0]!;
}
