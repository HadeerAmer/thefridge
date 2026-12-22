import {
  RedeemResponseSchema,
  type MachineEvent,
  type MachinePaymentRequest,
  type RedeemResponse,
} from "@thefridge/shared/contracts";
import { signedHeaders } from "@thefridge/shared/signing";

const WEBHOOK_TIMEOUT_MS = 5_000;
/** Longer than a webhook: a customer is waiting and the cloud may be starting up. */
const CALL_TIMEOUT_MS = 10_000;

export class CloudError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "CloudError";
  }
}

export type Delivery = { ok: boolean; reachable: boolean; permanent: boolean; detail: string | null };

/** Signed calls from a machine to the cloud backend. */
export class CloudClient {
  constructor(private readonly options: { cloudUrl: string; secret: string }) {}

  async redeem(machineId: string, code: string): Promise<RedeemResponse> {
    return RedeemResponseSchema.parse(await this.post(machineId, "/api/machine/v1/redeem", { code }));
  }

  async reportPayment(machineId: string, orderId: string, payment: MachinePaymentRequest): Promise<void> {
    await this.post(machineId, `/api/machine/v1/orders/${encodeURIComponent(orderId)}/payment`, payment);
  }

  async deliver(event: MachineEvent): Promise<Delivery> {
    try {
      const res = await this.send(event.machineId, "/api/machine/v1/events", event, WEBHOOK_TIMEOUT_MS);
      if (res.ok) return { ok: true, reachable: true, permanent: false, detail: null };
      // 4xx other than 408/429 will not succeed on retry (bad signature, invalid payload).
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      return { ok: false, reachable: true, permanent, detail: `HTTP ${res.status}` };
    } catch (error) {
      return { ok: false, reachable: false, permanent: false, detail: error instanceof Error ? error.message : "network error" };
    }
  }

  private async post(machineId: string, path: string, payload: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.send(machineId, path, payload, CALL_TIMEOUT_MS);
    } catch {
      throw new CloudError("Can't reach The Fridge cloud. Check the connection and try again.", 503);
    }
    const json = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    if (!res.ok) throw new CloudError(json?.error?.message ?? `Cloud error (${res.status})`, res.status);
    return json;
  }

  private send(machineId: string, path: string, payload: unknown, timeoutMs: number): Promise<Response> {
    const body = JSON.stringify(payload);
    return fetch(`${this.options.cloudUrl}${path}`, {
      method: "POST",
      headers: signedHeaders(this.options.secret, machineId, body),
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
}
