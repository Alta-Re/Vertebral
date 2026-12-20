// Plain JSON compared without text (AGENTS.md: never compare values by serializing them): whether a value read from
// plugin code is equal to one read before. Values are plain data, immutable by convention (the owner's rules of the
// hot-path pass: plain objects and arrays, data properties only, nothing a JSON text cannot hold).

// Reusable scratch stack for iterative traversal; slots are cleared before return so nothing is retained.
const stack: unknown[] = [];

/**
 * Whether `value` is the plain JSON `kept` is (a value read before), as their canonical JSON texts were the same: object keys in any order,
 * `-0` as `0`, a field that is missing other than one that is `undefined`. `skip` names a key of the outer objects left
 * out of both. Allocates nothing and counts nothing: its caller counts the walk.
 */
export function sameJson(kept: unknown, value: unknown, skip?: string): boolean {
	if (kept === value) return true;
	if (typeof kept !== "object" || kept === null || typeof value !== "object" || value === null) return false;
	let left: unknown = kept;
	let right: unknown = value;
	let omit = skip;
	let top = 0;
	let peak = 0;
	try {
		for (;;) {
			if (Array.isArray(left)) {
				if (!Array.isArray(right) || left.length !== right.length) return false;
				// Indexed: a for-of allocates an iterator per list.
				for (let index = 0; index < left.length; index++) {
					const a = left[index];
					const b = right[index];
					if (a === b) continue;
					if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
					stack[top++] = a;
					stack[top++] = b;
				}
			} else {
				if (Array.isArray(right)) return false;
				const leftRecord = left as { readonly [key: string]: unknown };
				const rightRecord = right as { readonly [key: string]: unknown };
				let keys = 0;
				// for-in: `Object.keys` allocates its list. Own keys only: a `__proto__` key is a key.
				for (const key in rightRecord) {
					if (key === omit) continue;
					if (!Object.hasOwn(leftRecord, key)) return false;
					const a = leftRecord[key];
					const b = rightRecord[key];
					if (a !== b) {
						if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
						stack[top++] = a;
						stack[top++] = b;
					}
					keys++;
				}
				for (const key in leftRecord) if (key !== omit) keys--;
				if (keys !== 0) return false;
			}
			if (top > peak) peak = top;
			if (top === 0) return true;
			omit = undefined;
			right = stack[--top];
			left = stack[--top];
		}
	} finally {
		if (top > peak) peak = top;
		for (let index = 0; index < peak; index++) stack[index] = undefined;
		if (stack.length > 256) stack.length = 256;
	}
}
