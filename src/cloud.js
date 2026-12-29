import { WorkerEntrypoint } from "cloudflare:workers";
import { createWorker } from "./index.js";
import { callTool } from "./tools.js";
import { dailyFitness } from "./daily.js";

import { miConfigured, miAuthorize, miOfficial } from "./official.js";

export default class FitnessWorker extends WorkerEntrypoint {
  fetch(request) {
    return createWorker().fetch(request, this.env);
  }
  fitnessReady(origin) {
    return miConfigured(this.env) && this.env.MI_REDIRECT_URI === origin + "/mi-fitness/callback";
  }
  fitnessStart(state, origin) {
    return miAuthorize(this.env,state,origin);
  }
  async fitnessConnect(code) {
    return miOfficial(this.env,"connect",code);
  }
  async fitnessStatus() {
    const official = await miOfficial(this.env,"status");
    if (official) return official;
    return dailyFitness((name, args) => callTool(name, args, this.env), Date.now(), true);
  }
  async fitnessDays() {
    const official = await miOfficial(this.env,"read");
    if (official) return official;
    return dailyFitness((name, args) => callTool(name, args, this.env));
  }
}
