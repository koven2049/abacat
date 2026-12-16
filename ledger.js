#!/usr/bin/env node
"use strict";
const mod = require("./lib/ledger.js");
if (require.main === module) mod.runCli();
module.exports = mod;
