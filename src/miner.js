import { parentPort, workerData } from "node:worker_threads";
import { DIFFICULTY, proofHash } from "./consensus.js";

const header = typeof workerData === "string" ? workerData : workerData.header;
const prefix = "0".repeat(typeof workerData === "string" ? DIFFICULTY : workerData.difficulty);

for (let proofNonce = 0; Number.isSafeInteger(proofNonce); proofNonce++) {
  const hash = proofHash(header, proofNonce);
  if (hash.startsWith(prefix)) {
    parentPort.postMessage({ proofNonce, hash });
    break;
  }
}
