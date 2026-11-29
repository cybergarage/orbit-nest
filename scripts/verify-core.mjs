import fs from "node:fs/promises";
import { createHash } from "node:crypto";
const provenance = JSON.parse(
	await fs.readFile("vendor/core-provenance.json", "utf8"),
);
const name = "@cybergarage/orbit";
const packageRoot = `node_modules/${name}`;
const manifest = JSON.parse(await fs.readFile("package.json", "utf8"));
const lock = JSON.parse(await fs.readFile("package-lock.json", "utf8"));
const dependency = lock.packages[packageRoot];
if (
	provenance.repository !== "https://github.com/cybergarage/orbit" ||
	!/^[a-f0-9]{40}$/.test(provenance.sourceCommit) ||
	!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(provenance.version) ||
	provenance.tag !== `v${provenance.version}` ||
	provenance.resolved !==
		`https://registry.npmjs.org/${name}/-/orbit-${provenance.version}.tgz` ||
	!/^sha512-[A-Za-z0-9+/]{86}==$/.test(provenance.integrity) ||
	manifest.dependencies[name] !== provenance.version ||
	lock.packages[""].dependencies[name] !== provenance.version ||
	dependency?.version !== provenance.version ||
	dependency?.resolved !== provenance.resolved ||
	dependency?.integrity !== provenance.integrity
)
	throw Error("Core npm dependency, provenance or lockfile mismatch");
if (process.argv.includes("--installed")) {
	const installed = JSON.parse(
		await fs.readFile(`${packageRoot}/package.json`, "utf8"),
	);
	if (installed.name !== name || installed.version !== provenance.version)
		throw Error("Installed package identity differs from the Core pin");
	const module = await fs.readFile(
		"node_modules/@cybergarage/orbit/dist/core/execution/scheduled-work.js",
	);
	if (
		createHash("sha256").update(module).digest("hex") !==
		provenance.moduleSha256
	)
		throw Error("Installed scheduler differs from pinned source");
	for (const [file, key] of [
		["dist/core/projects/sqlite-store.js", "projectStoreSha256"],
		["dist/core/projects/sqlite-worker.js", "projectWorkerSha256"],
		["dist/core/projects/service.js", "projectServiceSha256"],
		["dist/core/session/repository.js", "sessionRepositorySha256"],
		["dist/core/session/codec.js", "sessionCodecSha256"],
		["dist/core/projects/memory-service.js", "projectMemorySha256"],
		["dist/core/projects/memory-context.js", "memoryContextSha256"],
		["dist/core/projects/session-memory-tool.js", "sessionMemoryToolSha256"],
		["dist/core/projects/memory-search-tool.js", "memorySearchToolSha256"],
		["dist/core/agent.js", "agentSha256"],
		["dist/core/tools/builtins/index.js", "builtinFactorySha256"],
		["dist/core/models/adapters/ollama.js", "ollamaAdapterSha256"],

		["dist/core/execution/event-store.js", "eventStoreSha256"],
		["dist/core/execution/event-inbox.js", "eventInboxSha256"],
		["dist/core/execution/job-priority.js", "jobPrioritySha256"],
		["dist/core/models/adapters/apple.js", "appleAdapterSha256"],
		["native/apple-foundation-models/main.swift", "appleSourceSha256"],
	]) {
		const bytes = await fs.readFile(`node_modules/@cybergarage/orbit/${file}`);
		if (createHash("sha256").update(bytes).digest("hex") !== provenance[key])
			throw new Error(
				`Installed runtime module/source differs from pinned core: ${file}`,
			);
	}
}
console.log(
	`Verified Orbit ${provenance.version} from ${provenance.sourceCommit}`,
);
