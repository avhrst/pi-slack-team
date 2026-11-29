/** Zero means no wall-clock deadline. Keep it JSON-safe across tmux mailboxes. */
export function deadlineAfter(timeoutMs: number, now = Date.now()): number {
  return timeoutMs === 0 ? 0 : now + timeoutMs;
}

export function deadlineExpired(expiresAt: number, now = Date.now()): boolean {
  return expiresAt !== 0 && now >= expiresAt;
}

/** A finite turn or dialog limit wins over an unlimited one. */
export function earliestDeadline(...deadlines: number[]): number {
  const finite = deadlines.filter(deadline => deadline !== 0);
  return finite.length ? Math.min(...finite) : 0;
}
