// The page reports what it fails at (src/web/app-boundary.tsx), and among those reports a browser warning that is not a
// failure must not appear: "ResizeObserver loop completed with undelivered notifications" is Chromium saying a resize
// observer changed layout, its notification coming the next frame. Measured before this filter, it reached the owner's
// notices as "Page error (window, owner, /s/<id>, version <hash>): ResizeObserver loop completed with undelivered
// notifications" while a session's sheet opened on a phone-width page.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isBenignClientError } from "../../src/web/client-errors.ts";

describe("the page's error reports", () => {
	it("leaves out the browser's resize-loop warning, in the shapes it arrives in", () => {
		// A window error event carries the message as a string; an Error carries its name in front of it.
		assert.equal(isBenignClientError("ResizeObserver loop completed with undelivered notifications"), true);
		assert.equal(isBenignClientError("ResizeObserver loop completed with undelivered notifications."), true);
		assert.equal(isBenignClientError("Error: ResizeObserver loop completed with undelivered notifications."), true);
		assert.equal(isBenignClientError("ResizeObserver loop limit exceeded"), true);
	});

	it("keeps every real failure", () => {
		assert.equal(isBenignClientError("TypeError: Cannot read properties of null (reading 'id')"), false);
		assert.equal(isBenignClientError("ResizeObserver loop completed"), false);
		assert.equal(
			isBenignClientError("Error: ResizeObserver loop completed with undelivered notifications and more"),
			false,
		);
		assert.equal(isBenignClientError(""), false);
	});
});
