// What the chat's parts (Chat.tsx and the activity in src/web/activity) get from where a transcript is shown:
// navigation, the session and its working directory. Chat.tsx re-exports them.
import { createContext } from "react";
import type { ToolActivityTable } from "./activity/model.ts";

/** How tools' calls show, by tool name (`ToolActivities`, contributed by the plugins that own them). */
export const ToolActivityContext = createContext<ToolActivityTable>(new Map());
/** Opens a subagent conversation of the current session. */
export const OpenConversation = createContext<(conversationId: number) => void>(() => {});
/** The session's one-shot agents: conversation by the nested call ID that ran them (`<script call ID>/c<n>`). */
export const OneShotAgents = createContext<ReadonlyMap<string, number>>(new Map());
/** Owner-only navigation to another session's root; absent for guest views. */
export const OpenPeerConversation = createContext<((sessionId: string) => void) | undefined>(undefined);
/** Tool paths are displayed relative to the containing session's working directory. */
export const WorkingDirectory = createContext<string | undefined>(undefined);
/** Opens a cwd-relative file in the workspace panel; absent when the viewer has no workspace access. */
export const OpenWorkspaceFile = createContext<((path: string, line?: number) => void) | undefined>(undefined);
/** Shows one of the session's terminals in the terminal panel (owner only: guests have none). */
export const OpenTerminal = createContext<((terminalId: string) => void) | undefined>(undefined);
/** Download and artifact locators are scoped to the containing session, including child views. */
export const SessionId = createContext<string | undefined>(undefined);
/** Starts a reply to an entry; absent while the conversation accepts no replies (chat-mode turns them on). */
export const ReplyTo = createContext<((target: { entryId: number; name: string }) => void) | undefined>(undefined);
/**
 * Continues the session from a message (`/tree`, docs/tree.md): before a user message, whose text goes back to the
 * composer ("Edit"), or after an answer ("Branch from here"). Absent unless the owner views the main conversation.
 *
 * The callback alone, not `{ from, end }`: the conversation's last entry moves every time a turn arrives, and a context
 * handed a new object re-renders every consumer - so the transcript's rows re-rendered for a value almost none of them
 * read. Who may offer Branch is a property of the row instead (`Answer`'s `branchable`).
 */
export const BranchFrom = createContext<((entryId: number) => void) | undefined>(undefined);
/** Loads older history until an entry is retained; false when the conversation has no such entry. */
export const RevealEntry = createContext<((entryId: number) => Promise<boolean>) | undefined>(undefined);

/** A path as the session sees it: relative to its working directory when inside it. */
export function relativePath(cwd: string | undefined, path: string): string {
	// Windows reports `C:\dir\child`. Splitting that on "/" alone leaves one giant segment, nothing lines up with the
	// cwd, and every path stayed absolute - which is what a Windows browser showed for a subagent's cwd. The fold is
	// display only: what comes back is a label, not a path anything opens.
	const fold = (value: string): string => value.replace(/\\/g, "/");
	const root = cwd === undefined ? undefined : fold(cwd);
	const target = fold(path);
	// An absolute posix path and a drive-rooted Windows one both anchor the comparison.
	const anchored = (value: string): boolean => /^([A-Za-z]:)?\//.test(value);
	if (root === undefined || !anchored(root) || !anchored(target)) return path;
	const from = root.split("/").filter(Boolean);
	const to = target.split("/").filter(Boolean);
	let shared = 0;
	while (shared < from.length && from[shared] === to[shared]) shared++;
	return [...from.slice(shared).map(() => ".."), ...to.slice(shared)].join("/") || ".";
}
