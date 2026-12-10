const ANSI_REGEX = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x07\x1b]*(?:\x07|\x1b\\))/g;

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const BAR_HEAVY = "━";
export const BAR_HALF = "╼";
export const BAR_LIGHT = "─";

export function stripAnsi(text) {
	return String(text ?? "").replace(ANSI_REGEX, "");
}

function isWideCodePoint(code) {
	if (code < 0x1100) return false;
	return (
		(code >= 0x1100 && code <= 0x115f) ||
		code === 0x2329 ||
		code === 0x232a ||
		(code >= 0x2e80 && code <= 0x303e) ||
		(code >= 0x3040 && code <= 0xa4cf) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe10 && code <= 0xfe19) ||
		(code >= 0xfe30 && code <= 0xfe6f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x1f300 && code <= 0x1faff) ||
		(code >= 0x20000 && code <= 0x3fffd)
	);
}

function isCombiningCodePoint(code) {
	return (
		(code >= 0x0300 && code <= 0x036f) ||
		(code >= 0x1ab0 && code <= 0x1aff) ||
		(code >= 0x1dc0 && code <= 0x1dff) ||
		(code >= 0x20d0 && code <= 0x20ff) ||
		(code >= 0xfe00 && code <= 0xfe0f) ||
		(code >= 0xfe20 && code <= 0xfe2f) ||
		code === 0x200d
	);
}

export function charWidth(char) {
	const code = char.codePointAt(0);
	if (code === undefined || code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
	if (isCombiningCodePoint(code)) return 0;
	return isWideCodePoint(code) ? 2 : 1;
}

export function visibleWidth(text) {
	const plain = stripAnsi(text).replace(/\t/g, "  ");
	let width = 0;
	for (const char of plain) {
		width += charWidth(char);
	}
	return width;
}

export function truncateToWidth(text, maxWidth, ellipsis = "…") {
	if (maxWidth <= 0) return "";
	const str = String(text ?? "").replace(/\t/g, "  ");
	if (visibleWidth(str) <= maxWidth) return str;
	const ellipsisWidth = visibleWidth(ellipsis);
	const budget = Math.max(0, maxWidth - ellipsisWidth);
	let result = "";
	let width = 0;
	let hasAnsi = false;
	let osc8Open = false;
	let index = 0;
	while (index < str.length) {
		if (str[index] === "\x1b") {
			ANSI_REGEX.lastIndex = index;
			const match = ANSI_REGEX.exec(str);
			if (match && match.index === index) {
				const seq = match[0];
				if (seq.startsWith("\x1b]8;")) {
					osc8Open = !seq.startsWith("\x1b]8;;");
				}
				result += seq;
				hasAnsi = true;
				index += seq.length;
				continue;
			}
		}
		const code = str.codePointAt(index);
		const char = String.fromCodePoint(code);
		const w = charWidth(char);
		if (width + w > budget) break;
		result += char;
		width += w;
		index += char.length;
	}
	if (osc8Open) result += "\x1b]8;;\x07";
	if (maxWidth >= ellipsisWidth) result += ellipsis;
	if (hasAnsi) result += "\x1b[0m";
	return result;
}

export function wrapText(text, maxWidth) {
	const limit = Math.max(1, Math.floor(maxWidth));
	const normalized = stripAnsi(text).replace(/\t/g, "  ");
	const paragraphs = normalized.split(/\r?\n/);
	const lines = [];
	for (const paragraph of paragraphs) {
		if (!paragraph) {
			lines.push("");
			continue;
		}
		const tokens = paragraph.split(/(\s+)/);
		let current = "";
		let currentWidth = 0;
		for (const token of tokens) {
			if (!token) continue;
			const tokenWidth = visibleWidth(token);
			if (/^\s+$/.test(token)) {
				if (current && currentWidth + tokenWidth <= limit) {
					current += token;
					currentWidth += tokenWidth;
				}
				continue;
			}
			if (currentWidth + tokenWidth <= limit) {
				current += token;
				currentWidth += tokenWidth;
				continue;
			}
			if (current) {
				lines.push(current.trimEnd());
				current = "";
				currentWidth = 0;
			}
			if (tokenWidth <= limit) {
				current = token;
				currentWidth = tokenWidth;
				continue;
			}
			// Hard-wrap long unbroken tokens (such as OAuth URLs) without losing any characters.
			for (const char of token) {
				const w = charWidth(char);
				if (currentWidth + w > limit && current) {
					lines.push(current);
					current = char;
					currentWidth = w;
				} else {
					current += char;
					currentWidth += w;
				}
			}
		}
		if (current) lines.push(current.trimEnd());
	}
	return lines.length > 0 ? lines : [""];
}

export function padRight(text, targetWidth) {
	const str = truncateToWidth(text, targetWidth);
	const missing = targetWidth - visibleWidth(str);
	return missing > 0 ? str + " ".repeat(missing) : str;
}

export function padLeft(text, targetWidth) {
	const str = truncateToWidth(text, targetWidth);
	const missing = targetWidth - visibleWidth(str);
	return missing > 0 ? " ".repeat(missing) + str : str;
}

export function createStyle(theme) {
	const hasFg = typeof theme?.fg === "function";
	const hasBg = typeof theme?.bg === "function";
	const hasBold = typeof theme?.bold === "function";
	return {
		fg(color, text) {
			const value = String(text ?? "");
			if (!value) return "";
			return hasFg ? theme.fg(color, value) : value;
		},
		bg(color, text) {
			const value = String(text ?? "");
			if (!value) return "";
			return hasBg ? theme.bg(color, value) : value;
		},
		bold(text) {
			const value = String(text ?? "");
			if (!value) return "";
			return hasBold ? theme.bold(value) : value;
		},
	};
}

export function quotaColor(remainingPercent) {
	if (remainingPercent === undefined || !Number.isFinite(remainingPercent)) return "muted";
	if (remainingPercent <= 0) return "error";
	if (remainingPercent < 20) return "error";
	if (remainingPercent < 50) return "warning";
	return "success";
}

export function quotaRemainingExact(window) {
	const used = typeof window?.usedPercent === "number" && Number.isFinite(window.usedPercent)
		? window.usedPercent
		: undefined;
	if (used === undefined) return undefined;
	return Math.max(0, Math.min(100, 100 - used));
}

export function formatPercentLabel(remainingPercent) {
	if (remainingPercent === undefined || !Number.isFinite(remainingPercent)) return "--%";
	const clamped = Math.max(0, Math.min(100, remainingPercent));
	const roundedTenths = Math.round(clamped * 10) / 10;
	if (Number.isInteger(roundedTenths)) return `${roundedTenths}%`;
	return `${roundedTenths.toFixed(1)}%`;
}

export function formatCompactDuration(milliseconds) {
	const totalMinutes = Math.ceil(Math.max(0, milliseconds) / 60_000);
	if (totalMinutes === 0) return "now";
	const days = Math.floor(totalMinutes / (24 * 60));
	const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
	return `${minutes}m`;
}

/**
 * Renders a fine-grained single horizontal line progress bar using heavy/half/light
 * box-drawing glyphs (`━`, `╼`, `─`) for 2x sub-character precision.
 */
export function renderLineBar(remainingPercent, width, style, options = {}) {
	const cells = Math.max(1, Math.floor(width));
	const trackColor = options.trackColor ?? "dim";
	if (remainingPercent === undefined || !Number.isFinite(remainingPercent)) {
		return style.fg(trackColor, BAR_LIGHT.repeat(cells));
	}
	const clamped = Math.max(0, Math.min(100, remainingPercent));
	const fillColor = options.fillColor ?? quotaColor(clamped);
	const totalHalfSteps = cells * 2;
	let filledHalfSteps = Math.round((clamped / 100) * totalHalfSteps);
	// Keep a visible leading tip when a tiny non-zero quota remains so >0% is distinct from 0%.
	if (clamped > 0 && filledHalfSteps === 0) filledHalfSteps = 1;
	// Avoid showing 100% full when quota is strictly below 100%.
	if (clamped < 100 && filledHalfSteps === totalHalfSteps && totalHalfSteps > 1) {
		filledHalfSteps = totalHalfSteps - 1;
	}

	const fullCells = Math.floor(filledHalfSteps / 2);
	const hasHalf = filledHalfSteps % 2 === 1;
	const emptyCells = Math.max(0, cells - fullCells - (hasHalf ? 1 : 0));

	let output = "";
	if (fullCells > 0) output += style.fg(fillColor, BAR_HEAVY.repeat(fullCells));
	if (hasHalf) output += style.fg(fillColor, BAR_HALF);
	if (emptyCells > 0) output += style.fg(trackColor, BAR_LIGHT.repeat(emptyCells));
	return output;
}

/**
 * Renders a sleek single-horizontal-line gliding pulse animation for loading/waiting states.
 */
export function renderPulseLineBar(width, frame, style, options = {}) {
	const cells = Math.max(3, Math.floor(width));
	const pulseLength = Math.max(2, Math.min(4, Math.floor(cells / 3)));
	const span = cells + pulseLength;
	const head = ((frame % span) + span) % span;
	const start = head - pulseLength + 1;
	const color = options.color ?? "accent";
	const trackColor = options.trackColor ?? "dim";

	let output = "";
	for (let i = 0; i < cells; i++) {
		if (i >= start && i <= head) {
			const isEdge = i === head && i < cells - 1;
			output += style.fg(color, isEdge ? BAR_HALF : BAR_HEAVY);
		} else {
			output += style.fg(trackColor, BAR_LIGHT);
		}
	}
	return output;
}

export function spinnerFrame(frame) {
	return SPINNER_FRAMES[((frame % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) % SPINNER_FRAMES.length];
}

export function formatPreciseCountdown(milliseconds) {
	const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
	if (totalSeconds === 0) return "00:00";
	const days = Math.floor(totalSeconds / 86_400);
	const hours = Math.floor((totalSeconds % 86_400) / 3_600);
	const minutes = Math.floor((totalSeconds % 3_600) / 60);
	const seconds = totalSeconds % 60;
	const pad = (value) => String(value).padStart(2, "0");
	if (days > 0) return `${days}d ${hours}h ${pad(minutes)}m`;
	if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
	return `${pad(minutes)}:${pad(seconds)}`;
}

export function renderBoxHeader(title, rightTitle, innerWidth, style, borderColor = "borderAccent") {
	const leftLabel = title ? ` ${title} ` : "";
	const rightLabel = rightTitle ? ` ${rightTitle} ` : "";
	const leftWidth = visibleWidth(leftLabel);
	const rightWidth = visibleWidth(rightLabel);
	const available = Math.max(0, innerWidth - leftWidth - rightWidth - 2);
	if (leftWidth + rightWidth + 2 > innerWidth) {
		const combined = truncateToWidth(leftLabel, Math.max(0, innerWidth - 2));
		const fill = Math.max(0, innerWidth - 2 - visibleWidth(combined));
		return (
			style.fg(borderColor, "╭─") +
			combined +
			style.fg(borderColor, "─".repeat(fill) + "─╮")
		);
	}
	return (
		style.fg(borderColor, "╭─") +
		leftLabel +
		style.fg(borderColor, "─".repeat(available)) +
		rightLabel +
		style.fg(borderColor, "─╮")
	);
}

export function renderBoxDivider(title, innerWidth, style, borderColor = "borderMuted") {
	if (!title) {
		return style.fg(borderColor, "├" + "─".repeat(innerWidth) + "┤");
	}
	const label = truncateToWidth(` ${title} `, Math.max(0, innerWidth - 2));
	const fill = Math.max(0, innerWidth - 1 - visibleWidth(label));
	return (
		style.fg(borderColor, "├─") +
		label +
		style.fg(borderColor, "─".repeat(fill) + "┤")
	);
}

export function renderBoxRow(content, innerWidth, style, borderColor = "borderAccent") {
	const padded = padRight(content, innerWidth);
	return style.fg(borderColor, "│") + padded + style.fg(borderColor, "│");
}

export function renderBoxFooter(innerWidth, style, borderColor = "borderAccent") {
	return style.fg(borderColor, "╰" + "─".repeat(innerWidth) + "╯");
}

const CSI_ARROW_REGEX = /^\x1b\[1;(\d+)(?::(\d+))?([ABCD])$/;
const CSI_U_REGEX = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+)(?::(\d+))?)?u$/;

export function parseKey(data) {
	if (!data) return { name: "unknown", raw: data };
	if (data === "\x1b[A" || data === "\x1bOA") return { name: "up", raw: data };
	if (data === "\x1b[B" || data === "\x1bOB") return { name: "down", raw: data };
	if (data === "\x1b[C" || data === "\x1bOC") return { name: "right", raw: data };
	if (data === "\x1b[D" || data === "\x1bOD") return { name: "left", raw: data };
	const arrowMatch = CSI_ARROW_REGEX.exec(data);
	if (arrowMatch) {
		const eventType = arrowMatch[2] ? Number(arrowMatch[2]) : 1;
		if (eventType === 3) return { name: "unknown", raw: data };
		const map = { A: "up", B: "down", C: "right", D: "left" };
		return { name: map[arrowMatch[3]], raw: data };
	}
	const csiU = CSI_U_REGEX.exec(data);
	if (csiU) {
		const eventType = csiU[5] ? Number(csiU[5]) : 1;
		if (eventType === 3) return { name: "unknown", raw: data };
		const code = Number(csiU[1]);
		const shifted = csiU[2] ? Number(csiU[2]) : undefined;
		const mod = csiU[4] ? Number(csiU[4]) : 1;
		const hasCtrl = ((mod - 1) & 4) !== 0;
		const hasShift = ((mod - 1) & 1) !== 0;
		if (hasCtrl && (code === 99 || code === 67)) return { name: "ctrl+c", raw: data };
		if (code === 27) return { name: "escape", raw: data };
		if (code === 13) return { name: "enter", raw: data };
		if (code === 9) return { name: "tab", raw: data };
		if (code === 32) return { name: "space", raw: data };
		const effectiveCode = hasShift && shifted && shifted >= 33 && shifted <= 126 ? shifted : code;
		if (!hasCtrl && effectiveCode >= 33 && effectiveCode <= 126) {
			const char = String.fromCharCode(effectiveCode);
			return { name: char.toLowerCase(), char, raw: data };
		}
	}
	if (data === "\r" || data === "\n") return { name: "enter", raw: data };
	if (data === "\x1b") return { name: "escape", raw: data };
	if (data === "\x03") return { name: "ctrl+c", raw: data };
	if (data === "\t") return { name: "tab", raw: data };
	if (data === " ") return { name: "space", raw: data };
	if (data.length === 1) return { name: data.toLowerCase(), char: data, raw: data };
	return { name: "unknown", raw: data };
}
