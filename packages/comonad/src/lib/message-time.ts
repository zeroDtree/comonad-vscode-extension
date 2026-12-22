// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Clock text for a transcript stamp. Today is `HH:MM`; an earlier day this year adds `MM-DD`;
 * another year adds the year. A missing or non-positive timestamp stays empty.
 */
export function messageTime(at?: number, now: number = Date.now()): string {
	const value = Number(at);
	if (!Number.isFinite(value) || value <= 0) {
		return '';
	}
	const date = new Date(value);
	const current = new Date(Number(now));
	const pad = (part: number): string => String(part).padStart(2, '0');
	const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
	if (date.toDateString() === current.toDateString()) {
		return clock;
	}
	const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	return `${date.getFullYear() === current.getFullYear() ? day : `${date.getFullYear()}-${day}`} ${clock}`;
}
