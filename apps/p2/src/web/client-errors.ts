// Which of the page's error reports are worth reporting at all (src/web/app-boundary.tsx sends them to the server,
// which logs them and, for the owner, shows them among the owner's notices). A browser raises warnings of its own
// through the same window `error` event, and one of them is not a failure of anything.
/**
 * Whether `message` is the browser reporting a resize loop, which is not a failure of the page: "ResizeObserver loop
 * completed with undelivered notifications" is how Chromium says a resize observer changed layout and its notification
 * arrives next frame. The browser recovers by itself, nothing is lost, and nothing on the page is wrong. Measured:
 * opening a session's sheet on a phone-width page raises it, and reporting it put "Page error (window, owner,
 * /s/<id>, version <hash>): ResizeObserver loop completed with undelivered notifications" among the owner's notices.
 * The transcript test filters it out of its own recorder for the same reason (test/p2/ui-hidden-transcript.test.ts).
 */
export function isBenignClientError(message: string): boolean {
	// A window `error` event carries the message alone; an Error carries its name in front of it, and Chromium's own
	// text ends with a full stop.
	const bare = message.replace(/^\w*Error: /, "").replace(/\.$/, "");
	return (
		bare === "ResizeObserver loop completed with undelivered notifications" ||
		bare === "ResizeObserver loop limit exceeded"
	);
}
