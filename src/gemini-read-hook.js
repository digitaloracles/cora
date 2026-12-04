import { GEMINI_READ_REFUSED, geminiMediaRead, geminiReadPaths } from "./gemini-profile.js";

// Antigravity's PreToolUse hook for read_file (geminiHooks): the call arrives on stdin, the decision leaves on stdout.
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  let call = null;
  try { call = { name: "read_file", args: JSON.parse(input)?.toolCall?.args }; } catch {}
  const refused = Boolean(call && geminiReadPaths(call).length && !geminiMediaRead(call, process.argv[2] || ""));
  process.stdout.write(JSON.stringify(refused ? { decision: "deny", reason: GEMINI_READ_REFUSED } : { decision: "force_ask" }));
});
