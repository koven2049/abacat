"use strict";

// Each adapter maps agent IDs to sets of opaque session keys. Keep the wire IDs
// stable across releases and register their display names in session-format.mjs.
const platformCollectors = new Map([
  ["orca", {
    sync: db => require("./orca.js").syncOrcaSessions(db),
    read: db => require("./orca.js").readOrcaSessions(db),
  }],
]);

function platformsByAgent(db) {
  const agents = new Map();
  for (const [id, collector] of platformCollectors) {
    for (const [agent, keys] of collector.read(db)) {
      if (!agents.has(agent)) agents.set(agent, []);
      agents.get(agent).push({ id, keys });
    }
  }
  return agents;
}

module.exports = { platformCollectors, platformsByAgent };
