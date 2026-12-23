import {
	type BunD1Handle,
	type ConcurrentBunD1,
	createConcurrentBunD1,
	createMemoryBunD1,
} from "@signoff/db/bun-d1";

export type SqliteD1 = BunD1Handle;
export type ConcurrentSqliteD1 = ConcurrentBunD1;

export function createSqliteD1(): SqliteD1 {
	return createMemoryBunD1();
}

export function createConcurrentSqliteD1(count = 2): ConcurrentSqliteD1 {
	return createConcurrentBunD1(count);
}
