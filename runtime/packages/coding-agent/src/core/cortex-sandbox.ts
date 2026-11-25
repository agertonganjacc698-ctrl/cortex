import { pathToFileURL } from "node:url";

// Capture the host-provided configuration before extensions are initialized.
const modulePath = process.env.CORTEX_SANDBOX_MODULE;
const configText = process.env.CORTEX_SANDBOX_CONFIG;
const required = process.env.CORTEX_BRIDGE === "1";
const loaded: Promise<any> = modulePath && configText
  ? import(pathToFileURL(modulePath).href).then((module) => module.createToolSandbox(JSON.parse(configText)))
  : required ? Promise.reject(new Error("缺少宿主任务隔离配置")) : Promise.resolve(null);
// Initialization failures are delivered at each call, not as unhandled rejections.
loaded.catch(() => {});
export const cortexSandboxEnabled = required || Boolean(modulePath || configText);
export function getCortexSandbox(): Promise<any> { return loaded; }
