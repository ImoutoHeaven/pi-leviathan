import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";

const require = createRequire(import.meta.url);
let YAML = null;
try {
	YAML = require("yaml");
} catch {
	YAML = null;
}

const MISSING = "the yaml package is not installed (run npm install in the pi-leviathan directory)";
const files = new Map();

function firstLine(error) {
	const text = String(error?.message ?? error).split("\n")[0].trim().replace(/:$/, "");
	return text || "unreadable";
}

export function parseYamlText(text) {
	if (!YAML) return { error: MISSING };
	try {
		return { data: YAML.parse(text) };
	} catch (error) {
		return { error: `invalid YAML: ${String(error?.message ?? error).split("\n")[0]}` };
	}
}

export function parseJsonOrYaml(text) {
	try {
		return { data: JSON.parse(text) };
	} catch {
		return parseYamlText(text);
	}
}

export function parseYamlDocuments(text) {
	if (!YAML) return { error: MISSING };
	let documents;
	try {
		documents = YAML.parseAllDocuments(text);
	} catch (error) {
		return { error: firstLine(error) };
	}
	if (documents.length === 0) return { error: "the file is empty" };
	if (documents.length > 1) return { error: "the file holds more than one document" };
	const [document] = documents;
	if (document.errors.length > 0) return { error: firstLine(document.errors[0]) };
	try {
		return { data: document.toJS() };
	} catch (error) {
		return { error: firstLine(error) };
	}
}

export function cachedFile(path, kind, parse) {
	const key = `${kind}\u0000${path}`;
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return { error: `${basename(path)} unreadable` };
	}
	const hit = files.get(key);
	if (hit && hit.text === text) return hit;
	const entry = { text, ...parse(text) };
	files.set(key, entry);
	return entry;
}
