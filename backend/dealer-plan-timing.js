"use strict";
const { performance } = require("node:perf_hooks");

// Durations only: no plan text, account, token or row identifiers in logs.
function createMutationTiming({ now = () => performance.now(), log = value => console.info(value), eventName = "mutation_save_slow" } = {}) {
  const started = now(), stages = {};
  return {
    async measure(stage, work) {
      const begin = now();
      try { return await work(); }
      finally { stages[stage] = (stages[stage] || 0) + now() - begin; }
    },
    startQueue() {
      const begin = now();
      return () => { stages.queue = now() - begin; };
    },
    finish(res, status) {
      const durations = { ...stages, total: now() - started };
      res.setHeader("Server-Timing", Object.entries(durations).map(([key, value]) => `${key};dur=${value.toFixed(1)}`).join(", "));
      if (durations.total >= 1000) log(JSON.stringify({ event: eventName, status,
        ms: Object.fromEntries(Object.entries(durations).map(([key, value]) => [key, Math.round(value)])) }));
    }
  };
}
const createDealerPlanTiming = options => createMutationTiming({ eventName: "dealer_plan_save_slow", ...options });
module.exports = { createDealerPlanTiming, createMutationTiming };
