import { config } from "../config";
import { createStore } from "../store";

// Day-one shelves for every machine. While the simulator is running locally, use its
// "Reset all machines" button instead (it keeps the file's contents in memory).
await createStore(config).reset();
console.log(`Fridge simulator reset → ${config.FIREBASE_SERVICE_ACCOUNT ? "Firestore" : config.DATA_FILE}`);
process.exit(0);
