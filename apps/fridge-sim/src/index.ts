import { after } from "next/server";
import { CloudClient } from "./cloud";
import { config } from "./config";
import { createApp } from "./http/app";
import { Simulator } from "./simulator";
import { createStore } from "./store";
import { Touchscreen } from "./touchscreen";

function build() {
  const cloud = new CloudClient({ cloudUrl: config.CLOUD_URL, secret: config.WEBHOOK_SECRET });
  const sim = new Simulator(createStore(config), cloud, (task) =>
    after(() => task().catch((error) => console.error("[sim] webhook delivery failed:", error))),
  );
  return createApp({ sim, touchscreen: new Touchscreen(sim), config });
}

// Built on the first request (so a missing key is a clear error, not a failed deploy) and kept
// across hot reloads in development.
const cache = globalThis as unknown as { __sim?: ReturnType<typeof build> };
export const getApp = () => (cache.__sim ??= build());
