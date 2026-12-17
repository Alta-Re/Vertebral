// browser.open() waits for the document the navigation lands on. A page that replaces itself before it finishes
// loading (the /owner sign-in page's claim calls location.replace("/") once its POST answers) never reports
// DOMContentLoaded for the loaderId Page.navigate returned. Measured before the fix: the poll ran its 30 s and threw.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Browser, browserTests } from "./browser.ts";

test(
	"browser.open: a document that replaces itself before DOMContentLoaded is followed to its replacement",
	{ skip: !browserTests, timeout: 60_000 },
	async () => {
		const server = createServer((request, response) => {
			if (request.url === "/stream") {
				response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				// Never ends: the parser waits for more bytes, yields, and the timer replaces the document first.
				response.write(
					`<!doctype html><html><body><script>setTimeout(()=>location.replace("/done"), 100)</script><p>streaming`,
				);
				return;
			}
			response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			response.end("<!doctype html><html><body><h1>done</h1></body></html>");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as { port: number }).port;
		const browser = await Browser.start();
		try {
			await browser.open(`http://127.0.0.1:${port}/stream`);
			assert.equal(await browser.evaluate<string>("location.pathname"), "/done");
			assert.equal(await browser.evaluate<string>("document.querySelector('h1')?.textContent"), "done");
			await browser.open(`http://127.0.0.1:${port}/done`);
			assert.equal(await browser.evaluate<string>("document.querySelector('h1')?.textContent"), "done");
		} finally {
			await browser.close();
			server.closeAllConnections();
			server.close();
		}
	},
);

test(
	"browser.open: a stale load and a separate main-frame navigation cannot complete the requested load",
	{ skip: !browserTests, timeout: 60_000 },
	async () => {
		const server = createServer((request, response) => {
			response.setHeader("Content-Type", "text/html; charset=utf-8");
			if (request.url === "/requested") {
				response.write("<!doctype html><p>requested");
				return;
			}
			response.end("<!doctype html><p>loaded");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
		const browser = await Browser.start();
		let opening: Promise<void>;
		let pendingCommand: Promise<unknown>;
		try {
			await browser.open(`${origin}/prior`);
			const { frameTree } = (await browser.call("Page.getFrameTree")) as {
				frameTree: { frame: { id: string; loaderId: string } };
			};

			let settled = false;
			opening = browser.open(`${origin}/requested`);
			void opening
				.finally(() => {
					settled = true;
				})
				.catch(() => {});
			await browser.wait("location.pathname === '/requested' && document.readyState === 'loading'");
			// Inject late delivery of a lifecycle event from the previous loader after Chrome has committed the new one.
			browser.socket.emit(
				"message",
				Buffer.from(
					JSON.stringify({
						method: "Page.lifecycleEvent",
						params: { name: "DOMContentLoaded", frameId: frameTree.frame.id, loaderId: frameTree.frame.loaderId },
					}),
				),
			);
			await delay(100);
			assert.equal(settled, false, "a late DOMContentLoaded for the previous document was delivered");

			await browser.call("Page.navigate", { url: `${origin}/unrelated` });
			await browser.wait("location.pathname === '/unrelated' && document.readyState === 'complete'");
			await delay(100);
			assert.equal(settled, false, "an independent Page.navigate loaded a different document");
			pendingCommand = browser.evaluate("new Promise(() => {})");
			void pendingCommand.catch(() => {});
		} finally {
			await browser.close();
			server.closeAllConnections();
			server.close();
		}
		await assert.rejects(opening, /Chromium DevTools socket closed/);
		await assert.rejects(pendingCommand, /Chromium DevTools socket closed/);
	},
);
