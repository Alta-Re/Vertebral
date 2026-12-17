import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { buildBrowserScript } from "../../src/hosts/bundles.ts";
import { poll } from "./helpers.ts";

export const chromium =
	process.env.CHROMIUM_BIN ?? (process.env.PREFIX ? `${process.env.PREFIX}/lib/chromium/chrome` : "/usr/bin/chromium");
/**
 * Whether the Chromium UI tests run. Off on Android unless `P2_BROWSER_TESTS=1`: Chromium's processes plus the test's p2
 * server and workers exceed Android's limit of 32 child processes, and its phantom process killer then kills processes
 * (also the p2 the tests run under). Elsewhere on where Chromium is installed; `P2_BROWSER_TESTS=0` turns them off.
 */
export const browserTests =
	process.env.P2_BROWSER_TESTS === "1" ||
	(process.env.P2_BROWSER_TESTS !== "0" && process.platform !== "android" && existsSync(chromium));
/** The composer's editor (plugins/chat/draft-editor.tsx), a contenteditable element. */
export const COMPOSER = ".composer .draft-editor";
/** An expression: the composer's text as shown (file pills as their labels, caret slots left out). */
export const composerText = `document.querySelector(${JSON.stringify(COMPOSER)}).textContent.replaceAll('\u200B','')`;
/** An expression that replaces the composer's text with `text`, as typing would (an `input` event), the caret at its end. */
export const setComposer = (text: string): string =>
	`(()=>{const e=document.querySelector(${JSON.stringify(COMPOSER)});e.focus();e.textContent=${JSON.stringify(text)};const s=getSelection();s.selectAllChildren(e);s.collapseToEnd();e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}));})()`;

export class Browser {
	readonly process: ChildProcess;
	readonly profile: string;
	readonly socket: WebSocket;
	private id = 0;
	private loaded = new Set<string>();
	private mainFrame = "";
	private committedLoader = "";
	private navigationOrder = 0;
	private requestedReplacement?: { url: string; loaderId: string; order: number };
	private replacements = new Map<string, { loaderId: string; order: number }>();
	private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	private constructor(process: ChildProcess, profile: string, socket: WebSocket) {
		this.process = process;
		this.profile = profile;
		this.socket = socket;
		const rejectPending = (error: Error) => {
			for (const request of this.pending.values()) request.reject(error);
			this.pending.clear();
		};
		socket.on("error", rejectPending);
		socket.on("close", () => rejectPending(new Error("Chromium DevTools socket closed")));
		socket.on("message", (raw) => {
			const message = JSON.parse(raw.toString()) as {
				id?: number;
				result?: unknown;
				error?: { message: string };
				method?: string;
				params?: {
					name?: string;
					loaderId?: string;
					frameId?: string;
					frame?: { id: string; loaderId: string };
					url?: string;
					reason?: string;
					disposition?: string;
				};
			};
			const { method, params } = message;
			if (method === "Page.frameNavigated" && params?.frame?.id === this.mainFrame) {
				this.committedLoader = params.frame.loaderId;
				this.requestedReplacement = undefined;
			} else if (params?.frameId === this.mainFrame) {
				if (method === "Page.frameRequestedNavigation") {
					// Match a request from the committed document to the loader that actually starts it.
					const replacing = ["scriptInitiated", "metaTagRefresh", "httpHeaderRefresh"].includes(
						params.reason ?? "",
					);
					this.requestedReplacement =
						replacing && params.url && params.disposition === "currentTab"
							? { url: params.url, loaderId: this.committedLoader, order: ++this.navigationOrder }
							: undefined;
				} else if (method === "Page.frameStartedNavigating") {
					const request = this.requestedReplacement;
					this.requestedReplacement = undefined;
					if (params.loaderId && request && request.loaderId !== params.loaderId && request.url === params.url) {
						this.replacements.set(params.loaderId, { loaderId: request.loaderId, order: request.order });
					}
				} else if (method === "Page.frameClearedScheduledNavigation") {
					this.requestedReplacement = undefined;
				} else if (method === "Page.lifecycleEvent" && params.name === "DOMContentLoaded" && params.loaderId) {
					this.loaded.add(params.loaderId);
				}
			}
			if (!message.id) return;
			const request = this.pending.get(message.id);
			this.pending.delete(message.id);
			if (message.error) request?.reject(new Error(message.error.message));
			else request?.resolve(message.result);
		});
	}
	static async start(flags: string[] = []): Promise<Browser> {
		const profile = mkdtempSync(join(tmpdir(), "p2-browser-"));
		const process = spawn(
			chromium,
			[
				...(globalThis.process.env.PREFIX ? [`--browser-subprocess-path=${chromium}`] : []),
				"--headless=new",
				"--no-sandbox",
				"--no-zygote",
				"--disable-gpu",
				"--disable-dev-shm-usage",
				"--remote-debugging-address=127.0.0.1",
				"--remote-debugging-port=0",
				`--user-data-dir=${profile}`,
				...flags,
				"about:blank",
			],
			{ stdio: "ignore" },
		);
		// Chromium creates this file and then writes into it, and Windows locks a file that is being written: reading it on
		// `existsSync` alone threw `EBUSY ... open 'DevToolsActivePort'` in this `before` hook and took the whole file down
		// (measured: 3 of 5 runs of voice-ui alone on this host, two different machines' temp dirs). A write that has not
		// finished also reads as an empty or half line, which would have been a port of "". So the read is part of what is
		// bounded: it is retried until the first line is a port, not performed once after the bound.
		const portPath = join(profile, "DevToolsActivePort");
		let port = "";
		await poll(
			() => {
				try {
					port = readFileSync(portPath, "utf8").split("\n")[0]?.trim() ?? "";
				} catch {
					port = "";
				}
				return /^\d{2,5}$/.test(port);
			},
			20_000,
			"Chromium debugging port",
		);
		const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as {
			type: string;
			webSocketDebuggerUrl: string;
		}[];
		// Google Chrome also lists its component extensions' background pages; drive the tab.
		const page = targets.find((target) => target.type === "page") ?? targets[0]!;
		const socket = new WebSocket(page.webSocketDebuggerUrl);
		await new Promise<void>((resolve, reject) => {
			socket.once("open", resolve);
			socket.once("error", reject);
		});
		const browser = new Browser(process, profile, socket);
		await browser.call("Page.enable");
		const tree = (await browser.call("Page.getFrameTree")) as {
			frameTree: { frame: { id: string; loaderId: string } };
		};
		browser.mainFrame = tree.frameTree.frame.id;
		browser.committedLoader = tree.frameTree.frame.loaderId;
		await browser.call("Page.setLifecycleEventsEnabled", { enabled: true });
		return browser;
	}
	/** Sends a DevTools command to the page, or to an attached target's flat session (`evaluateInFrame`). */
	call(method: string, params: object = {}, sessionId?: string): Promise<unknown> {
		return new Promise((resolve, reject) => {
			if (this.socket.readyState !== WebSocket.OPEN) {
				reject(new Error("Chromium DevTools socket closed"));
				return;
			}
			const id = ++this.id;
			const message = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
			this.pending.set(id, { resolve, reject });
			this.socket.send(message, (error) => {
				if (error && this.pending.delete(id)) reject(error);
			});
		});
	}
	/**
	 * Evaluates `expression` in the out-of-process frame whose URL contains `url`: an artifact preview has an opaque
	 * origin, so the page itself cannot reach into it.
	 */
	async evaluateInFrame<T>(url: string, expression: string): Promise<T> {
		const { targetInfos } = (await this.call("Target.getTargets")) as {
			targetInfos: { targetId: string; type: string; url: string }[];
		};
		const target = targetInfos.find((info) => info.type === "iframe" && info.url.includes(url));
		if (!target) throw new Error(`No frame target for ${url.split(/[?#]/, 1)[0]}`);
		const { sessionId } = (await this.call("Target.attachToTarget", {
			targetId: target.targetId,
			flatten: true,
		})) as {
			sessionId: string;
		};
		try {
			const response = (await this.call(
				"Runtime.evaluate",
				{ expression, returnByValue: true, awaitPromise: true },
				sessionId,
			)) as { result: { value: T }; exceptionDetails?: unknown };
			if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
			return response.result.value;
		} finally {
			await this.call("Target.detachFromTarget", { sessionId }).catch(() => {});
		}
	}
	async evaluate<T>(expression: string): Promise<T> {
		const response = (await this.call("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise: true,
		})) as { result: { value: T }; exceptionDetails?: unknown };
		if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
		return response.result.value;
	}
	wait(expression: string): Promise<void> {
		return poll(() => this.evaluate<boolean>(`Boolean(${expression})`), 30_000, expression);
	}
	/** Gives this profile the local owner's session cookie, as the owner's sign-in link would. */
	async signIn(owner: { readonly port: number; readonly cookie: string }): Promise<void> {
		const [name, value] = owner.cookie.split("=", 2) as [string, string];
		await this.call("Network.setCookie", {
			name,
			value,
			url: `http://127.0.0.1:${owner.port}/`,
			httpOnly: true,
			sameSite: "Lax",
		});
	}
	async metrics(width: number, height: number): Promise<void> {
		await this.call("Emulation.setDeviceMetricsOverride", {
			width,
			height,
			mobile: width < 700,
			deviceScaleFactor: 1,
		});
	}
	async open(url: string): Promise<void> {
		// A navigation can be superseded by a history step the page had queued: after a test's `history.back()` the app
		// itself takes one more step back a few tens of milliseconds later (the drawer under a popped command menu),
		// and Chromium answers the next test's `Page.navigate` with `net::ERR_ABORTED`. Measured on this host in two
		// captured occurrences: a `history.go(-1)` from the bundle's navigation 43-45 ms after the test's back, in
		// flight when the next `open` began; the trail showed a `historySameDocument` traversal superseding the
		// `differentDocument` navigation. One retry after that traversal lands is the same navigation; a second abort,
		// or any other error, is still an error.
		const label = url.split(/[?#]/, 1)[0];
		for (let attempt = 0; ; attempt++) {
			const issued = this.navigationOrder;
			const result = (await this.call("Page.navigate", { url })) as { loaderId?: string; errorText?: string };
			if (!result.errorText) {
				if (result.loaderId) {
					// /owner can replace itself before DOMContentLoaded. Follow only replacements initiated by
					// this document or its successors, so a late event or a separate navigation cannot satisfy the wait.
					const loaderId = result.loaderId;
					await poll(
						() => {
							if (this.socket.readyState !== WebSocket.OPEN) throw new Error("Chromium DevTools socket closed");
							if (this.loaded.has(loaderId)) return true;
							if (!this.loaded.has(this.committedLoader)) return false;
							let before = Infinity;
							let replacement = this.replacements.get(this.committedLoader);
							while (replacement && replacement.order > issued && replacement.order < before) {
								if (replacement.loaderId === loaderId) return true;
								before = replacement.order;
								replacement = this.replacements.get(replacement.loaderId);
							}
							return false;
						},
						30_000,
						`new document loaded: ${label}`,
					);
				}
				return;
			}
			if (result.errorText !== "net::ERR_ABORTED" || attempt > 0) throw new Error(result.errorText);
			await new Promise((wake) => setTimeout(wake, 100));
		}
	}
	/**
	 * Runs a browser-only component fixture (`test/fixtures/<name>`) in the open page, compiled like the web bundle
	 * (`buildBrowserScript`) and evaluated through the debugger, which the page's CSP does not restrict. The fixture
	 * renders with its own React; the page's styles apply.
	 */
	async loadFixture(name: string): Promise<void> {
		await this.evaluate(await buildBrowserScript(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url))));
	}
	async click(selector: string): Promise<void> {
		const ready = `(() => { const e=document.querySelector(${JSON.stringify(selector)});if(!e||e.disabled)return false;for(let p=e;p;p=p.parentElement)if(p.getAnimations().some(a=>a.playState==='running'&&a.effect?.getTiming().iterations!==Infinity))return false;const r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return r.width>0&&r.height>0&&e.contains(hit); })()`;
		// What a reader does before clicking something that has scrolled away: wheel it into view. A scrollIntoView would not
		// do - no reader produces one, and a position the transcript saw no gesture for is read as a clamp and the answer at
		// the bottom is followed again. Being in view is not enough either: a message expanding under the pointer re-pins the
		// transcript a moment later and carries the target away, so this waits for the target to be clickable, wheeling again
		// whenever it has gone. The readiness check below stays the gate: an element something covers is still refused.
		for (let attempt = 0; attempt < 12; attempt++) {
			if (await this.evaluate<boolean>(ready)) break;
			const wheel = await this.evaluate<{ x: number; y: number; delta: number } | null>(
				`(() => { const e=document.querySelector(${JSON.stringify(selector)});if(!e||!e.isConnected)return null;const r=e.getBoundingClientRect();if(r.top>=0&&r.left>=0&&r.bottom<=innerHeight&&r.right<=innerWidth)return null;let s=e.parentElement;while(s&&!(s.scrollHeight>s.clientHeight+1))s=s.parentElement;const c=(s??document.documentElement).getBoundingClientRect();return {x:c.left+c.width/2,y:c.top+c.height/2,delta:r.top+r.height/2-innerHeight/2}; })()`,
			);
			if (wheel) {
				await this.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: wheel.x, y: wheel.y, button: "none" });
				await this.call("Input.dispatchMouseEvent", {
					type: "mouseWheel",
					x: wheel.x,
					y: wheel.y,
					deltaX: 0,
					deltaY: wheel.delta,
				});
			}
			await new Promise((wake) => setTimeout(wake, 250));
		}
		await this.wait(ready);
		const point = await this.evaluate<{ x: number; y: number }>(
			`(() => {const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`,
		);
		await this.clickPoint(point.x, point.y);
	}
	/**
	 * Opens the Settings window from the sidebar's gear (a click in the page: on phones the drawer may be closed) and
	 * then its section `label`, and waits for that section's page.
	 */
	async openSettings(label: string): Promise<void> {
		await this.wait(`document.querySelector('.drawer-foot .settings-open')`);
		await this.evaluate(`document.querySelector('.drawer-foot .settings-open').click()`);
		const item = `[...document.querySelectorAll('.settings-nav-item')].find((e) => e.textContent === ${JSON.stringify(label)})`;
		await this.wait(item);
		await this.evaluate(`${item}.click()`);
		await this.wait(`document.querySelector('.settings-pane > .settings-page')`);
	}
	async clickPoint(x: number, y: number): Promise<void> {
		await this.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
		await this.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
	}
	async close(): Promise<void> {
		void this.call("Browser.close").catch(() => {});
		// Browser.close acknowledges before Chromium (or its Docker wrapper) finishes flushing the profile.
		const exited = () => this.process.exitCode !== null || this.process.signalCode !== null;
		try {
			await poll(exited, 5000, "Chromium shutdown");
		} catch {
			this.process.kill("SIGTERM");
			try {
				await poll(exited, 5000, "Chromium termination");
			} catch {
				const pid = this.process.pid;
				if (process.platform === "win32" && pid !== undefined && !exited()) {
					// Node's Windows signals both terminate one process. Force the Chrome process tree down.
					await new Promise<void>((resolve) => {
						execFile(
							"taskkill.exe",
							["/PID", String(pid), "/T", "/F"],
							{ timeout: 5000, windowsHide: true },
							() => resolve(),
						);
					});
				}
				if (!exited()) this.process.kill("SIGKILL");
				await poll(exited, 5000, "Chromium forced shutdown");
			}
		} finally {
			this.socket.terminate();
		}
		try {
			rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		} catch (error) {
			// Windows may hold profile files briefly after Chrome exits.
			const { code } = error as NodeJS.ErrnoException;
			if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY")) throw error;
		}
	}
}
