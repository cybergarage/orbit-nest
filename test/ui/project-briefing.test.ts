import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { _electron as electron, expect, test } from "@playwright/test";
import { openBotPanel } from "./navigation";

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
