// browser.open() waits for the document the navigation lands on. A page that replaces itself before it finishes
// loading (the /owner sign-in page's claim calls location.replace("/") once its POST answers) never reports
// DOMContentLoaded for the loaderId Page.navigate returned. Measured before the fix: the poll ran its 30 s and threw.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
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
