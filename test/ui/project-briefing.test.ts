import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron, expect, type Page, test } from "@playwright/test";
import { openBotPanel, openContextTools } from "./navigation";

test("Project briefing previews its own scope and saves paused across restart", async () => {
	const profile = await fs.mkdtemp(path.join(os.tmpdir(), "nest-briefing-ui-"));
	const launch = () =>
		electron.launch({
			env: { ...process.env, NEST_TEST_DATA: profile },
			args: process.env.CI ? [".", "--no-sandbox"] : ["."],
		});
	let app = await launch();
	try {
		let page = await app.firstWindow();
		await page.evaluate(
			async ({ projectId, sessionId }) => {
				const api = (
					window as Window & {
						nest?: { call(command: string, input: object): Promise<unknown> };
					}
				).nest;
				if (!api) throw Error("Nest IPC is not available");
				const id = "research";
				await api.call("project-create", {
					id,
					name: "Synthetic briefing",
					operationId: projectId,
				});
				await api.call("session-create", {
					id,
					projectId,
					name: "Inbox conversation",
					operationId: sessionId,
				});
				await api.call("context-select", { id, sessionId });
			},
			{ projectId: randomUUID(), sessionId: randomUUID() },
		);
		await page
			.getByRole("button", { name: "Switch to Research companion" })
			.click();
		await openBotPanel(page, "tasks");
		await page.getByLabel("Task mode").selectOption("project-briefing");
		await page.locator("#prompt").fill("Summarize the approved notes");
		await page.getByRole("button", { name: "Preview task" }).click();
		await expect(page.locator("#proposal")).toContainText(
			"Only eligible Project notes are read",
		);
		await page
			.getByText("Recurring jobs · review before enabling", { exact: true })
			.click();
		await page.getByLabel("Schedule interval").selectOption("1440");
		await page.getByRole("button", { name: "Save paused briefing" }).click();
		await expect(
			page.getByText("Paused · no next run", { exact: true }),
		).toBeVisible();

		await app.close();
		app = await launch();
		page = await app.firstWindow();
		await page
			.getByRole("button", { name: "Switch to Research companion" })
			.click();
		await openBotPanel(page, "tasks");
		await expect(
			page.getByText("Paused · no next run", { exact: true }),
		).toBeVisible();
		await expect(
			page.getByRole("button", { name: "Run now", exact: true }),
		).toBeVisible();
		await openBotPanel(page, "conversations");
		await expect(
			page.getByRole("heading", { name: "Unseen results · 0", exact: true }),
		).toBeVisible();
	} finally {
		await app.close();
		await fs.rm(profile, { recursive: true, force: true });
	}
});

async function openProjectNotes(page: Page) {
	await openContextTools(page);
	const notes = page.locator("#project-notes-panel");
	await expect(notes).toBeVisible();
	if (!(await notes.evaluate((node) => (node as HTMLDetailsElement).open)))
		await notes.locator("summary").first().click();
	return notes;
}

test("Run now delivers a scoped briefing whose read receipt survives reopening", async () => {
	await exerciseBriefing("keep");
});

test("Deactivating a Project note during Run now prevents a saved briefing receipt", async () => {
	await exerciseBriefing("deactivate");
});

async function exerciseBriefing(noteAction: "keep" | "deactivate") {
	test.setTimeout(60000);
	const baseline = noteAction === "keep" ? process.env.NEST_BRIEFING_BASELINE_APP : undefined;
	const current = await fs.realpath(process.cwd());
	const initial = baseline === undefined ? current : await fs.realpath(baseline);
	if (baseline !== undefined) {
		expect(initial, "Baseline and candidate must be different app directories").not.toBe(current);
		await fs.access(path.join(initial, "dist", "main.cjs"));
	}
	const requests: string[] = [];
	let releaseResponse = () => {};
	const responseGate = new Promise<void>((resolve) => {
		releaseResponse = resolve;
	});
	const result = "Synthetic briefing result for the Inbox.";
	const stub = createServer(async (req, res) => {
		res.setHeader("Content-Type", "application/json");
		if (req.method === "GET" && req.url === "/api/tags") {
			res.end(JSON.stringify({ models: [{ name: "gemma4:12b", model: "gemma4:12b" }] }));
		} else if (req.method === "POST" && req.url === "/api/chat") {
			let body = "";
			for await (const chunk of req) body += chunk.toString();
			requests.push(body);
			if (noteAction === "deactivate") await responseGate;
			res.end(JSON.stringify({ message: { content: result } }));
		} else {
			res.writeHead(404).end("{}");
		}
	});
	try {
		await new Promise<void>((resolve, reject) => {
			stub.once("error", reject);
			stub.listen(11434, "127.0.0.1", resolve);
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EADDRINUSE" && !process.env.CI) {
			test.skip(true, "Local Ollama port is already in use");
			return;
		}
		throw error;
	}
	const profile = await fs.mkdtemp(path.join(os.tmpdir(), "nest-briefing-receipt-"));
	const launch = (checkout: string) =>
		electron.launch({
			cwd: checkout,
			env: { ...process.env, NEST_TEST_DATA: profile },
			args: process.env.CI ? [".", "--no-sandbox"] : ["."],
		});
	let app: Awaited<ReturnType<typeof launch>> | undefined;
	const note = "The approved marker is cobalt.";
	try {
		app = await launch(initial);
		let page = await app.firstWindow();
		await page.evaluate(
			async ({ projectId, sessionId }) => {
				const api = (
					window as Window & {
						nest?: { call(command: string, input: object): Promise<unknown> };
					}
				).nest;
				if (!api) throw Error("Nest IPC is not available");
				const id = "research";
				await api.call("project-create", { id, name: "Briefing project", operationId: projectId });
				await api.call("session-create", { id, projectId, name: "Briefing conversation", operationId: sessionId });
				await api.call("context-select", { id, sessionId });
			},
			{ projectId: randomUUID(), sessionId: randomUUID() },
		);
		await page.getByRole("button", { name: "Switch to Research companion" }).click();
		const notes = await openProjectNotes(page);
		await notes.getByLabel("New Project note", { exact: true }).fill(note);
		await notes.getByRole("button", { name: "Save Project note", exact: true }).click();
		await expect(notes.locator("[data-project-note]").getByText(note, { exact: true })).toBeVisible();
		await openBotPanel(page, "tasks");
		await page.getByLabel("Task mode").selectOption("project-briefing");
		await page.locator("#prompt").fill("Summarize the approved marker");
		await page.getByRole("button", { name: "Preview task" }).click();
		await expect(page.locator("#proposal")).toContainText("Only eligible Project notes are read");
		await page.getByText("Recurring jobs · review before enabling", { exact: true }).click();
		await page.getByLabel("Schedule interval").selectOption("1440");
		await page.getByRole("button", { name: "Save paused briefing" }).click();
		const routine = () => page.locator(".routine").filter({ hasText: "Summarize the approved marker" });
		const runNow = () => routine().getByRole("button", { name: "Run now", exact: true });
		await expect(routine()).toContainText("Paused · no next run");
		const routineId = await runNow().getAttribute("data-run-routine");
		const scope = await routine().locator(".scope").innerText();
		expect(routineId).toBeTruthy();
		expect(scope).toContain("Briefing project");
		await runNow().click();
		await openBotPanel(page, "conversations");
		const inbox = () => page.getByRole("region", { name: "Local result notifications" });
		const unread = () => inbox().getByRole("heading", { name: "Unseen results · 1", exact: true });
		const read = () => inbox().getByRole("heading", { name: "Unseen results · 0", exact: true });
		if (noteAction === "deactivate") {
			await expect.poll(() => requests.length).toBe(1);
			expect(requests[0]).toContain(note);
			const activeNotes = await openProjectNotes(page);
			await activeNotes.locator("[data-project-note]").filter({ hasText: note })
				.getByRole("button", { name: "Deactivate note", exact: true }).click();
			await activeNotes.getByRole("button", { name: "Confirm deactivate", exact: true }).click();
			await expect(activeNotes.getByText("No active notes.", { exact: true })).toBeVisible();
			releaseResponse();

			const inspect = () => inbox().getByRole("button", { name: "Inspect attempt", exact: true });
			const noSavedResult = async () => {
				await expect(read()).toBeVisible();
				await expect(inbox().getByRole("button", { name: "Open saved result", exact: true })).toHaveCount(0);
				await expect(inspect()).toHaveCount(1);
			};
			await openBotPanel(page, "conversations");
			await noSavedResult();
			const failedRun = await inspect().getAttribute("data-receipt");
			expect(failedRun).toBeTruthy();
			await inspect().click();
			const failed = page.locator('#activity article[data-status="failed"]');
			await expect(failed).toHaveCount(1);
			await failed.getByText("Saved execution outcome", { exact: true }).click();
			await expect(failed.getByText("Project notes changed; briefing result was not saved", { exact: true })).toBeVisible();
			await expect(failed.getByText(result, { exact: true })).toHaveCount(0);

			await app.close();
			app = await launch(current);
			page = await app.firstWindow();
			await page.getByRole("button", { name: "Switch to Research companion" }).click();
			await openBotPanel(page, "conversations");
			await noSavedResult();
			await expect(inspect()).toHaveAttribute("data-receipt", failedRun ?? "");
			expect(requests).toHaveLength(1);
			return;
		}
		await expect(unread()).toBeVisible({ timeout: 10000 });
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain(note);
		await inbox().getByRole("button", { name: "Open saved result", exact: true }).click();
		await expect(page.getByText(result, { exact: true })).toBeVisible();
		await openBotPanel(page, "conversations");
		await expect(unread()).toBeVisible();
		await inbox().getByRole("button", { name: "Mark result read", exact: true }).click();
		await expect(read()).toBeVisible();

		await app.close();
		app = await launch(current);
		page = await app.firstWindow();
		await page.getByRole("button", { name: "Switch to Research companion" }).click();
		await openBotPanel(page, "conversations");
		await expect(read()).toBeVisible();
		await expect(inbox().getByRole("button", { name: "Mark result read", exact: true })).toHaveCount(0);
		await openBotPanel(page, "tasks");
		await expect(routine()).toHaveCount(1);
		await expect(routine()).toContainText("Paused · no next run");
		await expect(routine().locator(".scope")).toHaveText(scope);
		await expect(runNow()).toHaveAttribute("data-run-routine", routineId ?? "");
		await expect(page.getByText(result, { exact: true })).toBeVisible();
		expect(requests).toHaveLength(1);
	} finally {
		releaseResponse();
		try {
			await app?.close();
		} finally {
			stub.closeAllConnections();
			await new Promise<void>((resolve) => stub.close(() => resolve()));
			await fs.rm(profile, { recursive: true, force: true });
		}
	}
}
