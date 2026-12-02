import { sweepLeftovers } from "./storage-leftovers.js";

try {
  console.log(JSON.stringify(sweepLeftovers(JSON.parse(process.argv[2]))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
