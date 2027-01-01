import { createConnection } from "node:net";
import "../../../packages/runtime/src/cloud-native-provider-service-main.ts";

const port = Number(process.env.PROOF_ANTHROPIC_PORT);
(globalThis as { proofOfTheBox?: unknown }).proofOfTheBox = {
	transport: { resolve: async () => ["93.184.216.34"], connect: () => createConnection({ host: "127.0.0.1", port }) },
	extraCa: process.env.PROOF_CA,
};
