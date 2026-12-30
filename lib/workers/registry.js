'use strict';
// Registry mapping worker names to their handler modules.
const { runLive } = require('./live');
const { runMarket } = require('./market');
const { runIntel } = require('./intel');
const { runResearch } = require('./research');
const { runPromote } = require('./promote');

const HANDLERS = {
  live: runLive,
  market: runMarket,
  intel: runIntel,
  research: runResearch,
  promote: runPromote
};

module.exports = { HANDLERS };
