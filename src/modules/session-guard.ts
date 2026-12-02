/**
 * Per-tenant session generation. Every logout / session invalidation starts a new generation;
 * a connection attempt captures the generation when it starts and must stop (never open a socket,
 * never save credentials) once it changed — so an attempt already in flight when the user logs
 * out cannot bring the session back.
 */
export class SessionGuard {
    private readonly generations = new Map<number, number>();

    current(tenantId: number): number {
        return this.generations.get(tenantId) ?? 0;
    }

    /** Invalidates every connection attempt started before this call. */
    revoke(tenantId: number): void {
        this.generations.set(tenantId, this.current(tenantId) + 1);
    }

    isCurrent(tenantId: number, generation: number): boolean {
        return this.current(tenantId) === generation;
    }
}
