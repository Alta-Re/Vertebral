// A filesystem-protected command channel, deliberately separate from the public HTTP server/proxy.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, request } from "node:http";
import { join } from "node:path";
import { type DevCommand, type DevResult, parseDevCommand } from "../runtime/dev-protocol.ts";
import { sendJson } from "../runtime/http.ts";
import { takeProcessLock } from "../runtime/process-lock.ts";

export async function readDevCommand(request: IncomingMessage): Promise<DevCommand> {
	let body = "";
	for await (const chunk of request) {
		body += String(chunk);
		if (Buffer.byteLength(body) > 16 * 1024) throw new Error("Dev command too large");
	}
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		throw new Error("Invalid dev command JSON");
	}
	return parseDevCommand(value);
}

/** A Unix socket lives in the data directory. Windows has no filesystem sockets, so the same channel is a named pipe,
 * named from that directory. */
const posixSocket = process.platform !== "win32";
const pipeName = (dataDir: string) =>
	`\\\\.\\pipe\\p2-dev-${createHash("sha256").update(dataDir).digest("hex").slice(0, 24)}`;
const socketPath = (dataDir: string) => (posixSocket ? join(dataDir, "dev.sock") : pipeName(dataDir));
export async function serveDevChannel(dataDir: string, execute: (command: DevCommand) => Promise<DevResult>) {
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const directory = await realpath(dataDir);
	const unlock = await takeProcessLock(`p2:dev-control:${directory}`);
	const path = posixSocket ? join(directory, "dev.sock") : pipeName(dataDir);
	let ownsPath = false;
	const server = createServer((request, response) => {
		void (async () => {
			try {
				if (request.method !== "POST" || request.url !== "/") throw new Error("POST / required");
				const result = await execute(await readDevCommand(request));
				sendJson(response, result.ok ? 200 : 409, result);
			} catch (error) {
				sendJson(response, 400, { ok: false, message: error instanceof Error ? error.message : String(error) });
			}
		})();
	});
	server.requestTimeout = 120_000;
	try {
		if (posixSocket) {
			const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				return undefined;
			});
			if (existing && !existing.isSocket()) throw new Error("Dev control path is not a Unix socket");
			await rm(path, { force: true });
		}
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, resolve);
		});
		// A named pipe has no file to own, remove, or chmod.
		ownsPath = posixSocket;
		if (posixSocket) await chmod(path, 0o600);
	} catch (error) {
		server.close();
		if (ownsPath) await rm(path, { force: true });
		await unlock();
		throw error;
	}
	return async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		if (posixSocket) await rm(path, { force: true });
		await unlock();
	};
}

export function sendDevCommand(dataDir: string, command: DevCommand, signal?: AbortSignal): Promise<DevResult> {
	return new Promise((resolve, reject) => {
		const req = request(
			{
				socketPath: socketPath(dataDir),
				signal,
				path: "/",
				method: "POST",
				headers: { "Content-Type": "application/json" },
			},
			(response) => {
				let body = "";
				response.on("data", (chunk: Buffer) => {
					body += chunk.toString();
					if (Buffer.byteLength(body) > 256 * 1024) response.destroy(new Error("Dev result too large"));
				});
				response.on("error", reject);
				response.on("end", () => {
					try {
						const value: unknown = JSON.parse(body);
						if (
							!value ||
							typeof value !== "object" ||
							!("ok" in value) ||
							typeof value.ok !== "boolean" ||
							!("message" in value) ||
							typeof value.message !== "string"
						)
							throw new Error("Invalid dev result");
						resolve(value as DevResult);
					} catch (error) {
						reject(error);
					}
				});
			},
		);
		req.setTimeout(120_000, () => req.destroy(new Error("Dev command timed out")));
		req.on("error", reject);
		req.end(JSON.stringify(command));
	});
}
