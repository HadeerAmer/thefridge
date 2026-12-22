import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MachineEvent } from "@thefridge/shared/contracts";
import { verifySignature } from "@thefridge/shared/signing";
import { CloudClient } from "./cloud";
import { Simulator } from "./simulator";
import { FileStore, parseServiceAccount, type MachineStore } from "./store";
import { Touchscreen } from "./touchscreen";

const SECRET = "test-secret";
const FRIDGE = "cbp-zayed";

/** A stand-in for the web app that checks signatures and records what it receives. */
class FakeCloud {
  events: MachineEvent[] = [];
  payments = 0;
  failNext = 0;
  order = { holdId: "", amountDueCents: 0 };
  server!: Server;

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const reply = (status: number, json: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
        const signed = verifySignature({
          secret: SECRET,
          body,
          timestamp: String(req.headers["x-fridge-timestamp"]),
          signature: String(req.headers["x-fridge-signature"]),
        });
        if (!signed.ok) return reply(401, {});
        if (req.url!.endsWith("/redeem")) {
          return reply(200, {
            orderId: "o1",
            orderNumber: "TF-1",
            purpose: "customer",
            customerName: "Nour Adel",
            items: [{ sku: "SAL-CRAB", name: "Crab Salad", qty: 1, unitPriceCents: 16000 }],
            ...this.order,
          });
        }
        if (req.url!.endsWith("/payment")) {
          this.payments += 1;
          return reply(200, {});
        }
        if (this.failNext > 0) {
          this.failNext -= 1;
          return reply(500, {});
        }
        this.events.push(JSON.parse(body));
        reply(200, {});
      });
    });
    await new Promise<void>((done) => this.server.listen(0, done));
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }
}

export function simulatorSuite(name: string, makeStore: () => MachineStore) {
  describe(name, () => {
    let cloud: FakeCloud;
    let sim: Simulator;
    let screen: Touchscreen;
    let pending: Promise<void>[];
    const settled = async () => {
      while (pending.length) await pending.pop();
    };
    const crab = async () => (await sim.change(FRIDGE, (f) => f.inventory(FRIDGE))).items.find((i) => i.sku === "SAL-CRAB")!;
    const hold = (ref: string, ttlSeconds = 900) =>
      sim.change(FRIDGE, (f) => f.createHold(FRIDGE, { ref, items: [{ sku: "SAL-CRAB", qty: 1 }], ttlSeconds, purpose: "customer" }));

    beforeEach(async () => {
      cloud = new FakeCloud();
      pending = [];
      const client = new CloudClient({ cloudUrl: await cloud.start(), secret: SECRET });
      sim = new Simulator(makeStore(), client, (task) => void pending.push(task()));
      screen = new Touchscreen(sim);
      await sim.list();
      await settled();
      cloud.events = [];
    });
    afterEach(async () => {
      await settled();
      cloud.server.close();
    });

    it("reserves, scans and dispenses", async () => {
      const before = await crab();
      const held = await hold("order-1");
      cloud.order = { holdId: held.id, amountDueCents: 0 };
      const session = await screen.scan(FRIDGE, "tf-abc");
      expect(session.status).toBe("completed");
      expect((await crab()).onHand).toBe(before.onHand - 1);
      await settled();
      expect(cloud.events.map((e) => e.type)).toEqual(["stock.changed", "vend.completed", "stock.changed"]);
    });

    it("charges once when the card is tapped twice", async () => {
      const held = await hold("order-2");
      cloud.order = { holdId: held.id, amountDueCents: 16000 };
      const session = await screen.scan(FRIDGE, "TF-ABC");
      expect(session.status).toBe("awaiting_payment");
      const results = await Promise.all([screen.pay(session.id, "card"), screen.pay(session.id, "card")]);
      expect(cloud.payments).toBe(1);
      expect(results.some((r) => r.status === "completed")).toBe(true);
    });

    it("releases an expired hold on the next visit and tells the cloud", async () => {
      const before = await crab();
      await hold("order-3", 60);
      await sim.store.update(FRIDGE, (r) => {
        r.machine.holds.at(-1)!.expiresAt = new Date(Date.now() - 1000).toISOString();
      });
      await sim.list();
      await settled();
      expect((await crab()).available).toBe(before.available);
      expect(cloud.events.some((e) => e.type === "hold.expired" && e.data.ref === "order-3")).toBe(true);
    });

    it("tells the cloud at once when an open screen notices the change", async () => {
      await hold("order-4", 60);
      await settled();
      await sim.store.update(FRIDGE, (r) => {
        r.machine.holds.at(-1)!.expiresAt = new Date(Date.now() - 1000).toISOString();
      });
      await sim.catchUp(FRIDGE);
      expect(pending).toHaveLength(0); // nothing left for after the response
      expect(cloud.events.some((e) => e.type === "hold.expired" && e.data.ref === "order-4")).toBe(true);
    });

    it("retries failed webhooks in order, without duplicates", async () => {
      cloud.failNext = 1;
      await Promise.all([hold("a"), sim.change(FRIDGE, (f) => f.update(FRIDGE, { notice: "Back soon" })), hold("b")]);
      await settled();
      expect(cloud.events.map((e) => e.type).sort()).toEqual(["machine.status", "stock.changed", "stock.changed"]);
      expect(new Set(cloud.events.map((e) => e.id)).size).toBe(3);
      const held = cloud.events.flatMap((e) => (e.type === "stock.changed" ? [e.data.items[0]!.held] : []));
      expect(held).toEqual([...held].sort((x, y) => x - y));
    });

    it("never gives the last item to two people", async () => {
      const { available } = await crab();
      const tries = await Promise.allSettled(Array.from({ length: available + 2 }, (_, i) => hold(`rush-${i}`)));
      expect(tries.filter((t) => t.status === "fulfilled")).toHaveLength(available);
    });

    it("rejects unknown machines", async () => {
      await expect(sim.change("nope", () => 1)).rejects.toThrow(/not found/);
    });

    it("pushes changes to an open screen", async () => {
      let latest = 0;
      const stop = sim.store.watch((records) => {
        latest = records.find((r) => r.machine.id === FRIDGE)!.machine.holds.length;
      }, console.error);
      const held = (await sim.store.list()).find((r) => r.machine.id === FRIDGE)!.machine.holds.length;
      await hold("watched");
      await expect.poll(() => latest).toBe(held + 1);
      stop();
    });
  });
}

simulatorSuite("Simulator (local file store)", () => new FileStore(null));

describe("Firebase key", () => {
  const key = { project_id: "p", client_email: "a@b.c", private_key: "k" };
  it("accepts the JSON file as text or base64, and explains anything else", () => {
    expect(parseServiceAccount(`  ${JSON.stringify(key, null, 2)}\n`).project_id).toBe("p");
    expect(parseServiceAccount(Buffer.from(JSON.stringify(key)).toString("base64")).project_id).toBe("p");
    expect(() => parseServiceAccount('{"apiKey":"x"}')).toThrow(/whole JSON file/);
  });
});
