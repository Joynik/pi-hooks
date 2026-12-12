import { CONFIG_DIR_NAME, getAgentDir, ProjectTrustStore } from "@earendil-works/pi-coding-agent";

import { registerHooks } from "./extension.js";

export default function piHooks(pi) {
    const flag = "approve-project-hooks";
    pi.registerFlag(flag, {
        description: "Approve project command hooks for this invocation",
        type: "boolean",
        default: false,
    });
    registerHooks(pi, {
        getAgentDir,
        projectDir: CONFIG_DIR_NAME,
        approveProjectHooks: (cwd, agentDir) =>
            pi.getFlag(flag) === true || new ProjectTrustStore(agentDir).get(cwd) === true,
    });
}
