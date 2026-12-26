// A nearly full disk (on a Raspberry Pi: the SD card that the system and other services share) must not be filled the last few percent.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { makeProject, type ProjectFixture } from "./helpers/fixtures.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";
import { eventually } from "./helpers/wait.ts";
import { WsClient } from "./helpers/ws-client.ts";

describe("low disk space", () => {
	let ts: TestServer;
	let f: ProjectFixture;
	let free = 10 * 1024 ** 3;

	before(async () => {
		ts = await startTestServer({
			jobs: true,
			minFreeDiskBytes: 500 * 1024 ** 2,
			freeDisk: async () => free,
			tuning: { diskCheckIntervalMs: 20, sweepIntervalMs: 3_600_000, gcIntervalMs: 3_600_000 },
		});
		f = await makeProject(ts);
	});
	after(async () => ts.cleanup());

	it("refuses document updates and new projects while the free space is below the limit, and accepts them again when it recovers", async () => {
		const editor = await WsClient.open(ts.srv.wsUrl, f.editor.token, f.projectId);
		const watcher = await WsClient.open(ts.srv.wsUrl, f.owner.token, f.projectId);
		try {
			const docId = "disk-doc";
			const de = await editor.openDoc(docId);
			const dw = await watcher.openDoc(docId);
			de.ydoc.getText("t").insert(0, "fine");
			await watcher.waitUntil(() => (dw.ydoc.getText("t").toString() === "fine" ? true : undefined));
			assert.equal((await f.owner.post("/api/projects", { name: "while there is room" })).status, 200);

			free = 100 * 1024 ** 2; // 100 MiB left on the disk, 500 MiB wanted
			await eventually(() => (ts.srv.app.diskLow ? true : undefined), 3000, "the job to notice the full disk");

			de.ydoc.getText("t").insert(4, " + more");
			const error = await editor.waitForControl((m) => m.t === "doc-error" && m.code === "quota_exceeded");
			assert.match(String(error.message), /disk/);
			assert.equal(dw.ydoc.getText("t").toString(), "fine", "nothing reached the other participant");
			const refused = await f.owner.post("/api/projects", { name: "no room" });
			assert.equal(refused.status, 413);
			assert.equal(refused.json.error.code, "quota_exceeded");
			assert.equal((await f.owner.get("/api/projects")).status, 200, "reading still works");

			free = 10 * 1024 ** 3;
			await eventually(() => (ts.srv.app.diskLow ? undefined : true), 3000, "the job to notice the freed space");
			assert.equal((await f.owner.post("/api/projects", { name: "room again" })).status, 200);
			const de2 = await editor.openDoc("disk-doc-2");
			const dw2 = await watcher.openDoc("disk-doc-2");
			de2.ydoc.getText("t").insert(0, "works again");
			await watcher.waitUntil(() => (dw2.ydoc.getText("t").toString() === "works again" ? true : undefined));
		} finally {
			await Promise.all([editor.close(), watcher.close()]);
		}
	});
});
