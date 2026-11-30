import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

import { registerHooks } from "./extension.js";

export default function piHooks(pi) {
    registerHooks(pi, { getAgentDir, projectDir: CONFIG_DIR_NAME });
}
