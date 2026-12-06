import { readFileSync } from "node:fs";

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** The oldest iOS/macOS app this server works with; older apps ask their person to update. A test space can raise it while it runs. */
export const minAppVersion = () => process.env.CORA_MIN_APP_VERSION || "0.3.7";
