// Browser regressions for the reported Pi Mobile port failures. Only isolated fake-provider fixtures are used.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { CHAT_PARTICIPANT, Chat } from "../../plugins/chat/contract.ts";
import { Devices } from "../../plugins/devices/contract.ts";
import { SESSIONS_OWNER, Sessions } from "../../plugins/sessions/contract.ts";
import { Browser, browserTests, COMPOSER, setComposer } from "./browser.ts";
import { type Fixture, holdWith, http, startFixture, until } from "./helpers.ts";

describe("Pi Mobile UI regressions", { skip: !browserTests }, () => {
	let fixture: Fixture;
	let browser: Browser;
	const failures = new Set<string>();

	async function open(url: string): Promise<void> {
		await browser.open(url);
		try {
			await browser.wait(`Boolean(document.querySelector('${COMPOSER}') && !document.querySelector('.offline'))`);
		} catch (error) {
			const state = await browser.evaluate(
				'({ ready: document.readyState, editors: document.querySelectorAll(".draft-editor").length, offline: Boolean(document.querySelector(".offline")), title: document.querySelector("h1")?.textContent, hero: document.querySelector(".hero")?.className, dialogs: document.querySelectorAll("[role=dialog]").length, rootChildren: document.querySelector("#root")?.childElementCount })',
			);
			throw new Error(`browser readiness failed: ${JSON.stringify(state)}; ${[...failures].join("; ")}`, {
				cause: error,
			});
		}
	}

	before(async () => {
		fixture = await startFixture({ web: true });
		writeFileSync(join(fixture.workspace, "visible.txt"), "Workspace listing regression\n");
		browser = await Browser.start();
		browser.socket.on("message", (raw) => {
			const { method, params } = JSON.parse(raw.toString()) as {
				method?: string;
				params?: { errorText?: string; blockedReason?: string };
			};
			if (method === "Network.loadingFailed")
				failures.add(params?.errorText ?? params?.blockedReason ?? "network failure");
		});
		await browser.call("Network.enable");
		await browser.metrics(390, 844);
		await browser.signIn({ port: fixture.server.port, cookie: fixture.owner.cookie });
	});
	after(async () => {
		await browser?.close().catch(() => {});
		await fixture?.close();
	});

	it("opens Providers in the viewport after closing the translated phone drawer", async () => {
		await open(`http://127.0.0.1:${fixture.server.port}/new`);
		await browser.evaluate('document.querySelector("button[aria-label=Sessions]").click()');
		await browser.evaluate('document.querySelector(".drawer-foot .settings-open").click()');
		await browser.wait(
			'[...document.querySelectorAll(".settings-nav-item")].some(item => item.textContent === "Providers")',
		);
		await browser.evaluate(
			'[...document.querySelectorAll(".settings-nav-item")].find(item => item.textContent === "Providers").click()',
		);
		await browser.wait('Boolean(document.querySelector("[role=dialog] [aria-label=Providers]"))');
		// The sheet starts below the viewport during its slide animation; measure the final layout.
		await browser.wait(
			'[...document.querySelector("[role=dialog]").getAnimations()].every(animation => animation.playState === "finished")',
		);
		const visible = await browser.evaluate<boolean>(
			'(() => { const sheet = document.querySelector("[role=dialog]"); const rect = sheet.getBoundingClientRect(); return !sheet.closest(".drawer") && rect.left >= 0 && rect.right <= 390 && rect.bottom <= 844; })()',
		);
		assert(visible, "the Providers dialog must not be inside the off-screen drawer");
		await browser.evaluate('document.querySelector("[role=dialog] button[aria-label=Close]").click()');
	});

	it("opens Devices and offers a private one-time token to the localhost owner", async () => {
		await open(`http://127.0.0.1:${fixture.server.port}/new`);
		await browser.evaluate('document.querySelector("button[aria-label=Sessions]").click()');
		await browser.evaluate('document.querySelector(".drawer-foot .settings-open").click()');
		await browser.wait(
			'[...document.querySelectorAll(".settings-nav-item")].some(item => item.textContent === "Devices")',
		);
		await browser.evaluate(
			'[...document.querySelectorAll(".settings-nav-item")].find(item => item.textContent === "Devices").click()',
		);
		await browser.wait('Boolean(document.querySelector("[role=dialog] [aria-label=Devices] #owner-token"))');
		assert(await browser.evaluate<boolean>('/^[a-f0-9]{64}$/.test(document.querySelector("#owner-token").value)'));
		assert(
			await browser.evaluate<boolean>(
				'[...document.querySelectorAll("[role=dialog] button")].some(button => button.textContent.trim() === "Copy token")',
			),
		);
		await browser.evaluate('document.querySelector("[role=dialog] button[aria-label=Close]").click()');
	});

	it("has only the folder cwd button on New session, and applies a directory-picker selection", async () => {
		await open(`http://127.0.0.1:${fixture.server.port}/new`);
		assert.equal(await browser.evaluate<number>('document.querySelectorAll(".hero .cwd-pick").length'), 1);
		assert.equal(await browser.evaluate<number>('document.querySelectorAll(".hero input").length'), 0);
		// Delay only this disposable browser's transport so the loading interaction is deterministic.
		await browser.evaluate(
			`(() => { const send=WebSocket.prototype.send;window.originalPickerSend=send;WebSocket.prototype.send=function(data){setTimeout(()=>send.call(this,data),300)}; })()`,
		);
		// The folder button opens the location picker; its choice waits for the first listing, said inline.
		await browser.evaluate('document.querySelector(".cwd-pick").click()');
		await browser.wait('Boolean(document.querySelector(".location-loading"))');
		assert(
			await browser.evaluate<boolean>('document.querySelector(".location-use").disabled'),
			"the choice must be disabled while its initial listing loads",
		);
		await browser.evaluate("WebSocket.prototype.send=window.originalPickerSend;delete window.originalPickerSend");
		await browser.wait(
			'Boolean(!document.querySelector(".location-loading") && document.querySelector(".location-use:not(:disabled)"))',
		);
		await browser.evaluate("document.querySelector(\"button[aria-label='Type a path']\").click()");
		await browser.wait('Boolean(document.querySelector("input[aria-label=Directory]"))');
		await browser.evaluate(
			`(() => { const input = document.querySelector("input[aria-label=Directory]"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, ${JSON.stringify(fixture.workspace)}); input.dispatchEvent(new Event("input", { bubbles: true })); })()`,
		);
		await browser.evaluate('document.querySelector("input[aria-label=Directory]").form.requestSubmit()');
		await browser.wait(
			`Boolean([...document.querySelectorAll("button")].find(button => button.textContent.trim() === ${JSON.stringify(`Use ${fixture.workspace}`)}))`,
		);
		await browser.evaluate(
			`[...document.querySelectorAll("button")].find(button => button.textContent.trim() === ${JSON.stringify(`Use ${fixture.workspace}`)}).click()`,
		);
		await browser.wait(
			`document.querySelector('.cwd-pick span')?.textContent===${JSON.stringify(fixture.workspace)} && !document.querySelector('[role=dialog]')`,
		);
		assert.equal(
			await browser.evaluate<string>('document.querySelector(".cwd-pick span").textContent'),
			fixture.workspace,
		);
	});

	it("scrolls a long transcript and keeps its last answer above the floating composer", async () => {
		const owner = fixture.browser();
		const session = await (await holdWith(owner, Sessions, {}, ...SESSIONS_OWNER)).create(
			{
				cwd: fixture.workspace,
				title: "Long transcript",
			},
			BACKGROUND_CONTEXT,
		);
		const chat = await holdWith(owner, Chat, { session: session.id, conversation: 1 }, ...CHAT_PARTICIPANT);
		await chat.send(
			{
				text: Array.from({ length: 180 }, (_, i) => `Paragraph ${i}: scroll regression`).join("\n\n"),
				requestId: "scroll-regression",
			},
			BACKGROUND_CONTEXT,
		);
		await until(chat.view, (view) => Boolean(view?.entries.some((entry) => entry.model?.[0]?.role === "assistant")));
		// The transcript renders only the rows near the viewport: at the bottom, the long answer (the question above
		// it is taller than the viewport and what is rendered around it).
		const readyTranscript = `(() => {
			const scroller=document.querySelector('.main .chat .scroller');
			return Boolean(location.pathname==='/s/${session.id}' && scroller &&
				scroller.querySelector('.messages .assistant')?.textContent.includes('Paragraph 179: scroll regression') &&
				scroller.scrollHeight>scroller.clientHeight*3);
		})()`;
		const atBottom = `(() => { const s=document.querySelector('.main .chat .scroller');return Boolean(s && s.clientHeight>0 && s.scrollHeight-s.clientHeight-s.scrollTop<2); })()`;
		for (const [width, height] of [
			[390, 844],
			[1280, 900],
		]) {
			await browser.call("Emulation.setDeviceMetricsOverride", {
				width,
				height,
				deviceScaleFactor: 1,
				mobile: width === 390,
			});
			await open(`http://127.0.0.1:${fixture.server.port}/s/${session.id}`);
			// DOMContentLoaded/composer readiness is not transcript hydration, especially under suite load.
			await browser.wait(readyTranscript);
			await browser.wait(atBottom);
			const before = await browser.evaluate<{ top: number; x: number; y: number }>(
				'(() => { const s=document.querySelector(".scroller"),r=s.getBoundingClientRect();return {top:s.scrollTop,x:r.left+80,y:r.top+120}; })()',
			);
			await browser.call("Emulation.setTouchEmulationEnabled", { enabled: width === 390 });
			if (width === 390) {
				await browser.call("Input.dispatchTouchEvent", {
					type: "touchStart",
					touchPoints: [{ x: before.x, y: before.y }],
				});
				for (let step = 1; step <= 10; step++) {
					await browser.call("Input.dispatchTouchEvent", {
						type: "touchMove",
						touchPoints: [{ x: before.x, y: before.y + step * 30 }],
					});
					await browser.evaluate("new Promise(resolve=>setTimeout(resolve,30))");
				}
				// Lift after stopping: a synthetic fling can otherwise fight the subsequent bottom-button click.
				await browser.evaluate("new Promise(resolve=>setTimeout(resolve,150))");
				await browser.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
				await browser.wait(`document.querySelector('.main .chat .scroller')?.scrollTop < ${before.top - 100}`);
				await browser.wait(`Boolean(document.querySelector('button[aria-label="Scroll to bottom"]'))`);
				await browser.evaluate(`document.querySelector('button[aria-label="Scroll to bottom"]').click()`);
				await browser.wait(atBottom);
				before.top = await browser.evaluate<number>('document.querySelector(".scroller").scrollTop');
			}
			await browser.call("Emulation.setTouchEmulationEnabled", { enabled: false });
			if (width === 390) {
				// A fresh document ends Chromium's synthetic touch scroll sequence before exercising a mouse wheel.
				await open(`http://127.0.0.1:${fixture.server.port}/s/${session.id}`);
				await browser.wait(readyTranscript);
				await browser.wait(atBottom);
				before.top = await browser.evaluate<number>('document.querySelector(".scroller").scrollTop');
			}
			await browser.call("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x: before.x,
				y: before.y,
				deltaX: 0,
				deltaY: -500,
			});
			await browser.wait(`document.querySelector('.main .chat .scroller')?.scrollTop < ${before.top - 100}`);
			await browser.wait(`Boolean(document.querySelector('button[aria-label="Scroll to bottom"]'))`);
			await browser.evaluate(`document.querySelector('button[aria-label="Scroll to bottom"]').click()`);
			await browser.wait(`!document.querySelector('button[aria-label="Scroll to bottom"]')`);
			await browser.wait(atBottom);
			assert(
				await browser.evaluate<boolean>(
					'document.querySelector(".messages").lastElementChild.getBoundingClientRect().bottom <= document.querySelector(".dock").getBoundingClientRect().top + 1',
				),
				"the final answer must not be covered by the composer",
			);
			await browser.evaluate(setComposer("slow\none\ntwo\nthree"));
			await browser.wait(`document.querySelector('${COMPOSER}')?.clientHeight >= 96`);
			await browser.evaluate(`document.querySelector('.composer').requestSubmit()`);
			await browser.wait(`document.querySelector('.streaming .elanor-markdown')?.textContent.length > 100`);
			await browser.call("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x: before.x,
				y: before.y,
				deltaX: 0,
				deltaY: -500,
			});
			await browser.wait(`Boolean(document.querySelector('button[aria-label="Scroll to bottom"]'))`);
			// The reader's position is where the answer's start is on screen: an answer growing below the reader moves
			// nothing on screen.
			const answerTop = `document.querySelector('.streaming').closest('.row').getBoundingClientRect().top`;
			await browser.evaluate(
				`(async () => { let previous=${answerTop},stable=0;for(let frame=0;frame<90;frame++){await new Promise(requestAnimationFrame);const next=${answerTop};stable=next===previous?stable+1:0;previous=next;if(stable>=5)return;}throw new Error('Wheel scrolling did not settle');})()`,
			);
			const paused = await browser.evaluate<{ top: number; length: number }>(
				`({top:${answerTop},length:document.querySelector('.streaming .elanor-markdown').textContent.length})`,
			);
			await browser.wait(
				`document.querySelector('.streaming .elanor-markdown')?.textContent.length > ${paused.length + 150}`,
			);
			const after = await browser.evaluate<number>(answerTop);
			assert(
				Math.abs(after - paused.top) < 20,
				`streaming must preserve the reader's position while unfollowed: ${width}px, ${paused.top} -> ${after}`,
			);
			await browser.evaluate(`document.querySelector('button[aria-label="Scroll to bottom"]').click()`);
			await browser.wait(
				`!document.querySelector('.streaming') && !document.querySelector('button[aria-label="Scroll to bottom"]')`,
			);
			await browser.wait(atBottom);
		}
		await browser.metrics(390, 844);
	});

	it("loads workspace files when opened immediately after the chat attaches, including after reload", async () => {
		const owner = fixture.browser();
		const sessions = await holdWith(owner, Sessions, {}, ...SESSIONS_OWNER);
		const session = await sessions.create(
			{ cwd: fixture.workspace, title: "Workspace regression" },
			BACKGROUND_CONTEXT,
		);
		for (let attempt = 0; attempt < 2; attempt++) {
			await open(`http://127.0.0.1:${fixture.server.port}/s/${session.id}`);
			await browser.wait(`Boolean(document.querySelector('button[aria-label="Workspace files and changes"]'))`);
			await browser.evaluate(`document.querySelector('button[aria-label="Workspace files and changes"]').click()`);
			await browser.wait(
				`[...document.querySelectorAll('.workspace-row')].some(button => button.querySelector('.workspace-name')?.textContent === 'visible.txt')`,
			);
			await browser.evaluate(
				`[...document.querySelectorAll('.workspace-row')].find(button => button.querySelector('.workspace-name')?.textContent === 'visible.txt').click()`,
			);
			await browser.wait(
				'document.querySelector(".workspace")?.textContent.includes("Workspace listing regression")',
			);
			await browser.evaluate(`document.querySelector('button[aria-label="Close workspace"]').click()`);
		}
	});

	it("redeems a fragment owner link, removes the token and signs out all devices from the Devices sheet", async () => {
		const { token } = await fixture.browser().hold(Devices, {}, BACKGROUND_CONTEXT).token(BACKGROUND_CONTEXT);
		const origin = `http://127.0.0.1:${fixture.server.port}`;
		await open(`${origin}/owner#${token}`);
		// Home: the app at `/`, which opens the Familiar's session.
		assert(
			await browser.evaluate<boolean>(
				'(location.pathname === "/" || location.pathname.startsWith("/s/")) && location.hash === ""',
			),
		);
		const cookies = (await browser.call("Network.getCookies", { urls: [origin] })) as {
			cookies: { name: string; httpOnly: boolean; sameSite: string }[];
		};
		const cookie = cookies.cookies.find((entry) => entry.name === `p2_owner_${fixture.server.port}`);
		assert(cookie?.httpOnly);
		assert(cookie?.sameSite === "Lax");
		assert.equal(
			(
				await http(fixture.server.port, "/owner/claim", {
					method: "POST",
					headers: { Origin: origin, "Content-Type": "application/json" },
					body: JSON.stringify({ token }),
				})
			).status,
			403,
		);
		await browser.evaluate('document.querySelector("button[aria-label=Sessions]").click()');
		await browser.evaluate('document.querySelector(".drawer-foot .settings-open").click()');
		await browser.wait(
			'[...document.querySelectorAll(".settings-nav-item")].some(item => item.textContent === "Devices")',
		);
		await browser.evaluate(
			'[...document.querySelectorAll(".settings-nav-item")].find(item => item.textContent === "Devices").click()',
		);
		await browser.wait('Boolean(document.querySelector("[role=dialog] [aria-label=Devices]"))');
		// Redeemed on loopback, the link is a local session: it mints owner links itself.
		await browser.wait('Boolean(document.querySelector("#owner-token")?.value)');
		await browser.evaluate(
			'[...document.querySelectorAll("[role=dialog] button")].find(button => button.textContent.trim() === "Sign out all devices").click()',
		);
		await browser.wait(
			'[...document.querySelectorAll("[role=dialog] button")].some(button => button.textContent.trim() === "Confirm sign out all devices")',
		);
		await browser.evaluate(
			'[...document.querySelectorAll("[role=dialog] button")].find(button => button.textContent.trim() === "Confirm sign out all devices").click()',
		);
		await browser.wait('location.pathname === "/owner" && Boolean(document.querySelector("#sign-in"))');
		const after = (await browser.call("Network.getCookies", { urls: [origin] })) as { cookies: { name: string }[] };
		assert(!after.cookies.some((entry) => entry.name === `p2_owner_${fixture.server.port}`));
	});
});
