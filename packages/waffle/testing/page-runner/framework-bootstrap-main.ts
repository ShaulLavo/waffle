import { installFrameworkBootstrap } from "./framework-bootstrap.js"
const config: unknown = Reflect.get(window, "__waffleFrameworkConfiguration")
const missingConfiguration = () => new Error("Missing framework bootstrap configuration")
if (typeof config !== "object" || config === null) throw missingConfiguration()
if (!("run" in config) || !("token" in config) || !("kind" in config) || !("url" in config))
  throw missingConfiguration()
if (typeof config.run !== "string" || typeof config.token !== "string") throw missingConfiguration()
if (typeof config.url !== "string") throw missingConfiguration()
if (config.kind !== "orchestrator" && config.kind !== "tester") throw missingConfiguration()
installFrameworkBootstrap({
  run: config.run,
  token: config.token,
  kind: config.kind,
  url: config.url,
  trace: "trace" in config && config.trace === true,
})
