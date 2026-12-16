"use strict";

function isHelpFlag(argument) {
  return argument === "-h" || argument === "--help";
}

function helpPath(args, valueOptions = []) {
  const positionals = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--") return null;
    if (isHelpFlag(argument)) return positionals;
    if (valueOptions.includes(argument)) {
      const value = args[index + 1];
      if (value !== undefined && value !== "--" && !isHelpFlag(value)) index += 1;
    } else if (!argument.startsWith("-")) {
      positionals.push(argument);
    }
  }
  return null;
}

module.exports = { helpPath };
