// A long conversation in the browser: opening it receives only the newest entries (plugins/chat/window.ts), scrolling
// up pages in the rest, and switching to another session and back keeps the held view and its pages (a lingering
// hold, src/runtime/linger.ts): nothing is sent again.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { SESSIONS_OWNER, Sessions, SessionTransfer } from "../../plugins/sessions/contract.ts";
import { bigSessionEntries } from "../fixtures/big-session.ts";
import { Browser, browserTests } from "./browser.ts";
import { type Fixture, holdWith, startFixture } from "./helpers.ts";

/** Counts what the page's WebSockets receive (`window.__received`, characters). */
const COUNT_RECEIVED = `(() => {
	window.__received = 0;
	const Native = WebSocket;
	window.WebSocket = class extends Native {
		constructor(...args) {
			super(...args);
			this.addEventListener("message", (event) => { window.__received += String(event.data).length; });
		}
	};
})()`;

const input = (selector: string, value: string) =>
	`(()=>{const e=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`;
describe("long conversation in the browser", { skip: !browserTests }, () => {
	let fixture: Fixture, browser: Browser, long: string, other: string;
	before(async () => {
		fixture = await startFixture({ web: true });
		const sessions = await holdWith(fixture.browser(), Sessions, {}, ...SESSIONS_OWNER);
		long = (await sessions.create({ cwd: fixture.workspace, title: "Long one" }, BACKGROUND_CONTEXT)).id;
		other = (await sessions.create({ cwd: fixture.workspace, title: "Other one" }, BACKGROUND_CONTEXT)).id;
		const entries = bigSessionEntries(600, 4_000);
		await fixture.server.host.root(
			async (ctx) => (await ctx.get(SessionTransfer, { session: long })).seed({ entries }, ctx),
			BACKGROUND_CONTEXT,
		);
		browser = await Browser.start();
		await browser.signIn(fixture.owner);
		await browser.call("Page.addScriptToEvaluateOnNewDocument", { source: COUNT_RECEIVED });
	});
	after(async () => {
		await browser?.close();
		await fixture?.close();
	});

	it("opens with the newest entries, pages in the rest, and switches back without resending", async () => {
		await browser.metrics(1200, 900);
		await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${long}`);
		await browser.wait(`document.querySelector('.messages')?.textContent.includes('Fixed module 75')`);
		const opened = await browser.evaluate<number>("window.__received");
		assert.ok(opened < 1_500_000, `first view: ${opened} characters`);
		assert.equal(
			await browser.evaluate<boolean>(
				`document.querySelector('.messages').textContent.includes('module 1 and fix')`,
			),
			false,
		);
		// Scrolling up pages in older entries until the conversation's start.
		await browser.wait(`(() => {
			const scroller = document.querySelector('.scroller');
			scroller.scrollTop = 0;
			scroller.dispatchEvent(new Event('scroll'));
			return document.querySelector('.messages').textContent.includes('module 1 and fix') && !document.querySelector('.earlier');
		})()`);
		// Another session and back: the held view and its pages are still there, nothing is sent again.
		const before = await browser.evaluate<number>("window.__received");
		const row = (title: string) =>
			`[...document.querySelectorAll('.session-row')].find((row) => row.querySelector('a.session-main')?.textContent.includes(${JSON.stringify(title)}))?.querySelector('a.session-main').click() ?? true`;
		await browser.evaluate(row("Other one"));
		await browser.wait(`document.querySelector('.topbar h1')?.textContent === 'Other one'`);
		await browser.evaluate(row("Long one"));
		await browser.wait(`document.querySelector('.topbar h1')?.textContent === 'Long one'`);
		// It opens at the bottom (only the rows near the viewport are rendered); its start is a scroll away.
		await browser.wait(`(() => {
			const scroller = document.querySelector('.scroller');
			if (scroller) scroller.scrollTop = 0;
			return Boolean(document.querySelector('.messages')?.textContent.includes('module 1 and fix'));
		})()`);
		const switched = (await browser.evaluate<number>("window.__received")) - before;
		assert.ok(switched < 100_000, `switching back received ${switched} characters`);
		assert.ok(other);
	});

	it("a search hit opens the conversation at an old message, paging back to it", async () => {
		// Search lives on the sessions list page (plugins/sessions/sidebar/ListPage.tsx, aria-label "Search sessions and
		// messages"): a message hit calls requestReveal for its entry and opens its conversation, which lands at that
		// message. The in-conversation `input[type=search]` this test drove is in no product file - measured, the page
		// holds only a file input and no [class*=search] at all - so the entry point moved, not the behaviour.
		await browser.open(`http://127.0.0.1:${fixture.server.port}/list/other`);
		await browser.wait(
			`document.querySelector('.list-page input[aria-label="Search sessions and messages"]') && !document.querySelector('.offline')`,
		);
		await browser.evaluate(input('input[aria-label="Search sessions and messages"]', "module 2 and fix"));
		await browser.wait(
			`[...document.querySelectorAll('.list-page .hit')].some((hit) => hit.textContent.includes('module 2 and fix'))`,
		);
		await browser.evaluate(
			`[...document.querySelectorAll('.list-page .hit')].find((hit) => hit.textContent.includes('module 2 and fix')).click()`,
		);
		await browser.wait(
			`[...document.querySelectorAll('[data-entry].flash')].some((element) => element.textContent.includes('module 2 and fix'))`,
		);
	});
});
