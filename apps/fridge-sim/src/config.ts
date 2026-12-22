import { z } from "zod";

const blankAsUnset = (value: unknown) => (value === "" ? undefined : value);

const EnvSchema = z.object({
  CLOUD_URL: z.preprocess(blankAsUnset, z.url().default("http://localhost:3000")).transform((url) => url.replace(/\/+$/, "")),
  MACHINE_API_KEY: z.preprocess(blankAsUnset, z.string().min(8).default("dev-machine-api-key")),
  WEBHOOK_SECRET: z.preprocess(blankAsUnset, z.string().min(8).default("dev-webhook-secret")),
  /** The service-account JSON from the Firebase console (raw or base64). Unset = local file, for development. */
  FIREBASE_SERVICE_ACCOUNT: z.preprocess(blankAsUnset, z.string().optional()),
  DATA_FILE: z.preprocess(blankAsUnset, z.string().default(".data/state.json")),
  VERCEL: z.string().optional(),
});

export const config = EnvSchema.parse(process.env);
export type Config = typeof config;
