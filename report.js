#!/usr/bin/env node
"use strict";
const mod = require("./lib/report.js");
if (require.main === module) mod.runCli();
module.exports = mod;
