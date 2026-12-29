import { WorkerEntrypoint } from "cloudflare:workers";
import { createWorker } from "./index.js";
import { callTool } from "./tools.js";
import { dailyFitness } from "./daily.js";

export default class FitnessWorker extends WorkerEntrypoint {
  fetch(request) {
    return createWorker().fetch(request, this.env);
  }
  async fitnessStatus() {
    return dailyFitness((name, args) => callTool(name, args, this.env), Date.now(), true);
  }
  async fitnessDays() {
    return dailyFitness((name, args) => callTool(name, args, this.env));
  }
}
