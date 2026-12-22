import { getApp } from "@/index";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300; // the live-update stream

/** Every path that isn't a file in /public goes to the Hono app (machine API, simulator, docs). */
async function handler(req: Request): Promise<Response> {
  try {
    return await getApp().fetch(req);
  } catch (error) {
    // Setup problems, e.g. a missing Firebase key.
    const message = error instanceof Error ? error.message : "The simulator couldn't start";
    console.error("[sim]", message);
    return Response.json({ error: { code: "not_configured", message } }, { status: 503 });
  }
}

export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
