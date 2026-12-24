"use strict";

const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");

// Both fixtures run the same graph of named TS imports in one realm. Pi and
// platform imports are supplied by the sandbox, CommonJS by its require hook.
// Keep source offsets intact for Node's coverage reporter.
function loadExtension(entry, sandbox) {
	const context = vm.createContext(sandbox);
	const modules = new Map();
	function load(filename) {
		if (modules.has(filename)) return modules.get(filename);
		const imports = {};
		const exports = [];
		const source = stripTypeScriptTypes(readFileSync(filename, "utf8"))
			.replace(/^[ \t]*import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["'];/gm, (line, bindings, specifier) => {
				if (specifier.startsWith(".")) {
					const dependency = load(path.resolve(path.dirname(filename), specifier));
					for (const binding of bindings.split(",")) {
						if (!binding.trim()) continue;
						const [name, alias = name] = binding.trim().split(/\s+as\s+/);
						if (!Object.hasOwn(dependency, name)) throw new Error(`Missing ${name} in ${specifier}`);
						imports[alias] = dependency[name];
					}
				}
				return line.replace(/[^\n]/g, " ");
			})
			.replace(/^[ \t]*export (default )?(?=(?:async )?(?:function|const|class|let) (\w+))/gm, (prefix, isDefault, name) => {
				exports.push(isDefault ? `default: ${name}` : name);
				return " ".repeat(prefix.length);
			});
		const evaluate = vm.compileFunction(source + "\nreturn {" + exports.join(", ") + "};", Object.keys(imports), {
			filename, parsingContext: context,
		});
		const result = evaluate(...Object.values(imports));
		modules.set(filename, result);
		return result;
	}
	return load(entry).default;
}

module.exports = { loadExtension };
