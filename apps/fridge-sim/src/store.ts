import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { cert, getApps, initializeApp, type ServiceAccount } from "firebase-admin/app";
import { initializeFirestore, type Firestore } from "firebase-admin/firestore";
import { notFound } from "./domain/errors";
import { freshRecords, type MachineRecord } from "./record";
import type { Config } from "./config";

/** Where machine records live: Firestore when hosted, a JSON file on a developer's laptop. */
export interface MachineStore {
  list(): Promise<MachineRecord[]>;
  /** Atomic read-change-write. `change` may run again on a conflict, so it must only touch the record. */
  update<T>(machineId: string, change: (record: MachineRecord) => T): Promise<T>;
  /** Puts every machine back to day one. */
  reset(): Promise<void>;
  /** Calls back with all records now and after every change, until the returned function is called. */
  watch(onRecords: (records: MachineRecord[]) => void, onError: (error: Error) => void): () => void;
}

export function createStore(config: Config): MachineStore {
  if (config.FIREBASE_SERVICE_ACCOUNT) return new FirestoreStore(connect(config.FIREBASE_SERVICE_ACCOUNT));
  if (config.VERCEL) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT is not set. Add it in Vercel → Settings → Environment Variables, then redeploy.");
  }
  return new FileStore(config.DATA_FILE);
}

// ------------------------------------------------------------- Firestore

const COLLECTION = "sim_machines";

export function parseServiceAccount(raw: string): ServiceAccount & { project_id: string } {
  const text = raw.trim();
  try {
    const json = JSON.parse(text.startsWith("{") ? text : Buffer.from(text, "base64").toString("utf8"));
    if (json.project_id && json.client_email && json.private_key) return json;
  } catch {
    // Falls through to the explanation below. The value itself is a secret, so it is never printed.
  }
  throw new Error(
    "FIREBASE_SERVICE_ACCOUNT must be the whole JSON file from Firebase → Project settings → Service accounts → Generate new private key.",
  );
}

function connect(raw: string): Firestore {
  const account = parseServiceAccount(raw);
  const app = getApps()[0] ?? initializeApp({ credential: cert(account), projectId: account.project_id });
  // REST starts faster than gRPC on a cold function; listeners still use gRPC.
  return initializeFirestore(app, { preferRest: true });
}

export class FirestoreStore implements MachineStore {
  constructor(private readonly db: Firestore) {}

  private get machines() {
    return this.db.collection(COLLECTION);
  }

  async list(): Promise<MachineRecord[]> {
    const snapshot = await this.machines.get();
    if (snapshot.empty) {
      await this.seed();
      return this.list();
    }
    return inMenuOrder(snapshot.docs.map((doc) => doc.data() as MachineRecord));
  }

  async update<T>(machineId: string, change: (record: MachineRecord) => T): Promise<T> {
    const ref = this.machines.doc(machineId);
    const run = () =>
      this.db.runTransaction(async (tx) => {
        const doc = await tx.get(ref);
        if (!doc.exists) return null;
        const record = doc.data() as MachineRecord;
        const before = JSON.stringify(record);
        const result = change(record);
        const after = JSON.stringify(record);
        // Going through JSON drops `undefined`, which Firestore rejects.
        if (after !== before) tx.set(ref, JSON.parse(after));
        return { result };
      });
    let done = await run();
    if (!done) {
      if (!freshRecords().some((r) => r.machine.id === machineId)) throw notFound(`Machine ${machineId}`);
      await this.seed();
      done = await run();
    }
    if (!done) throw notFound(`Machine ${machineId}`);
    return done.result;
  }

  async reset(): Promise<void> {
    const batch = this.db.batch();
    for (const record of freshRecords()) batch.set(this.machines.doc(record.machine.id), JSON.parse(JSON.stringify(record)));
    await batch.commit();
  }

  watch(onRecords: (records: MachineRecord[]) => void, onError: (error: Error) => void): () => void {
    return this.machines.onSnapshot((snapshot) => {
      if (snapshot.empty) return void this.seed().catch(onError);
      onRecords(inMenuOrder(snapshot.docs.map((doc) => doc.data() as MachineRecord)));
    }, onError);
  }

  /** First start. Two requests may race here; whichever creates a machine first wins. */
  private async seed(): Promise<void> {
    await Promise.all(
      freshRecords().map((record) =>
        this.machines
          .doc(record.machine.id)
          .create(JSON.parse(JSON.stringify(record)))
          .catch((error: { code?: number | string }) => {
            if (error.code !== 6 && error.code !== "already-exists") throw error;
          }),
      ),
    );
  }
}

function inMenuOrder(records: MachineRecord[]): MachineRecord[] {
  const order = new Map(freshRecords().map((r, i) => [r.machine.id, i]));
  return records.sort((a, b) => (order.get(a.machine.id) ?? 99) - (order.get(b.machine.id) ?? 99));
}

// ------------------------------------------------------------- local file

export class FileStore implements MachineStore {
  private readonly changes = new EventEmitter().setMaxListeners(0);
  private records: MachineRecord[];

  /** `file: null` keeps everything in memory (tests). */
  constructor(private readonly file: string | null) {
    this.records = this.load() ?? freshRecords();
  }

  async list(): Promise<MachineRecord[]> {
    return structuredClone(this.records);
  }

  async update<T>(machineId: string, change: (record: MachineRecord) => T): Promise<T> {
    const index = this.records.findIndex((r) => r.machine.id === machineId);
    if (index < 0) throw notFound(`Machine ${machineId}`);
    const record = structuredClone(this.records[index]!);
    const result = structuredClone(change(record));
    if (JSON.stringify(record) !== JSON.stringify(this.records[index])) {
      this.records[index] = record;
      this.save();
    }
    return result;
  }

  async reset(): Promise<void> {
    this.records = freshRecords();
    this.save();
  }

  watch(onRecords: (records: MachineRecord[]) => void): () => void {
    const send = () => onRecords(structuredClone(this.records));
    this.changes.on("change", send);
    send();
    return () => this.changes.off("change", send);
  }

  private load(): MachineRecord[] | null {
    if (!this.file || !existsSync(this.file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as { version: number; records: MachineRecord[] };
      return parsed.version === 2 ? parsed.records : null;
    } catch {
      return null;
    }
  }

  private save(): void {
    if (this.file) {
      const path = resolve(this.file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, JSON.stringify({ version: 2, records: this.records }, null, 2));
      renameSync(`${path}.tmp`, path); // atomic replace so a crash never leaves half a file
    }
    this.changes.emit("change");
  }
}
