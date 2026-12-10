import { formatWindowLength } from "../quota.js";
import {
	createStyle,
	formatCompactDuration,
	formatPercentLabel,
	quotaColor,
	quotaRemainingExact,
	renderLineBar,
	renderPulseLineBar,
	spinnerFrame,
	truncateToWidth,
	visibleWidth,
} from "./format.js";

const SPINNER_INTERVAL_MS = 90;
const SWITCH_BANNER_DURATION_MS = 1800;

function getWindowResetAt(window, now) {
	return (
		window?.resetAt ??
		(window?.resetAfterSeconds === undefined ? undefined : now + window.resetAfterSeconds * 1000)
	);
}

function getActiveAccount(view) {
	return view?.accounts?.find((account) => account.active);
}

function collectWindows(snapshot, now) {
	if (!snapshot) return [];
	const pairs = [
		{ window: snapshot.primary, fallback: "5h" },
		{ window: snapshot.secondary, fallback: "7d" },
	];
	const items = [];
	for (const { window, fallback } of pairs) {
		const remaining = quotaRemainingExact(window);
		if (remaining === undefined) continue;
		const label = formatWindowLength(window.windowSeconds, fallback);
		const resetAt = getWindowResetAt(window, now);
		const reset = resetAt !== undefined ? formatCompactDuration(resetAt - now) : undefined;
		items.push({ label, remaining, reset });
	}
	return items;
}

export class StatusWidgetController {
	constructor(options = {}) {
		this.now = options.now ?? (() => Date.now());
		this.spinnerIntervalMs = options.spinnerIntervalMs ?? SPINNER_INTERVAL_MS;
		this.switchBannerMs = options.switchBannerMs ?? SWITCH_BANNER_DURATION_MS;
		this.view = undefined;
		this.refreshing = false;
		this.frame = 0;
		this.switchNotice = undefined;
		this.spinnerTimer = undefined;
		this.switchTimer = undefined;
		this.tui = undefined;
		this.disposed = false;
	}

	setView(view) {
		this.view = view;
		this.requestRender();
	}

	setRefreshing(active) {
		const next = Boolean(active);
		if (this.refreshing === next) return;
		this.refreshing = next;
		if (next) {
			this.startSpinner();
		} else {
			this.stopSpinner();
		}
		this.requestRender();
	}

	notifySwitch(fromAlias, toAlias) {
		if (!fromAlias || !toAlias || fromAlias === toAlias || this.disposed) return;
		this.switchNotice = { from: fromAlias, to: toAlias };
		if (this.switchTimer) clearTimeout(this.switchTimer);
		this.switchTimer = setTimeout(() => {
			this.switchTimer = undefined;
			this.switchNotice = undefined;
			this.requestRender();
		}, this.switchBannerMs);
		this.switchTimer.unref?.();
		this.requestRender();
	}

	startSpinner() {
		if (this.spinnerTimer || this.disposed) return;
		this.spinnerTimer = setInterval(() => {
			this.frame = (this.frame + 1) % 600;
			this.requestRender();
		}, this.spinnerIntervalMs);
		this.spinnerTimer.unref?.();
	}

	stopSpinner() {
		if (!this.spinnerTimer) return;
		clearInterval(this.spinnerTimer);
		this.spinnerTimer = undefined;
	}

	requestRender() {
		if (!this.disposed) this.tui?.requestRender?.();
	}

	dispose() {
		this.disposed = true;
		this.stopSpinner();
		if (this.switchTimer) {
			clearTimeout(this.switchTimer);
			this.switchTimer = undefined;
		}
		this.tui = undefined;
	}

	createComponent(tui, theme) {
		this.tui = tui;
		const style = createStyle(theme);
		const controller = this;
		return {
			render(width) {
				return controller.renderLines(width, style);
			},
			invalidate() {},
			dispose() {
				controller.dispose();
			},
		};
	}

	renderLines(width, style) {
		const maxWidth = Math.max(1, Math.floor(width || 80));
		const now = this.now();
		const barPrefix = style.fg("borderMuted", "│") + " ";

		if (!this.view) {
			const loading = this.refreshing
				? `${style.fg("accent", spinnerFrame(this.frame))} ${style.fg("muted", "loading Codex accounts…")}`
				: style.fg("muted", "accounts: initializing…");
			return [truncateToWidth(barPrefix + loading, maxWidth)];
		}

		if (this.view.accounts.length === 0) {
			return [
				truncateToWidth(
					`${barPrefix}${style.fg("muted", "accounts:")} ${style.fg("accent", "/accounts add")}`,
					maxWidth,
				),
			];
		}

		const mode = this.view.mode ?? "auto";
		const active = getActiveAccount(this.view);
		if (!active) {
			const msg =
				mode === "specified"
					? "specified account unavailable · /accounts use or auto"
					: "no active account selected";
			return [truncateToWidth(`${barPrefix}${style.fg("warning", "◆")} ${style.fg("warning", msg)}`, maxWidth)];
		}

		const modeColor = mode === "specified" ? "warning" : "accent";
		const icon = this.refreshing
			? style.fg("accent", spinnerFrame(this.frame))
			: this.switchNotice
				? style.fg("accent", "⇄")
				: style.fg(modeColor, mode === "specified" ? "◆" : "●");
		const modeTag = style.fg(modeColor, mode === "specified" ? "PIN" : "AUTO");
		const aliasText = this.switchNotice
			? `${style.fg("muted", this.switchNotice.from)} ${style.fg("accent", "➔")} ${style.bold(this.switchNotice.to)}`
			: style.bold(active.alias);

		const leftPart = `${barPrefix}${icon} ${modeTag} ${aliasText}`;
		const windows = collectWindows(active.quota, now);

		if (windows.length === 0) {
			if (this.refreshing) {
				const pulse = renderPulseLineBar(12, this.frame, style);
				return [truncateToWidth(`${leftPart}  ${pulse} ${style.fg("dim", "refreshing…")}`, maxWidth)];
			}
			if (active.cooldown) {
				const remaining = formatCompactDuration(active.cooldown.until - now);
				return [
					truncateToWidth(
						`${leftPart}  ${style.fg("warning", `${active.cooldown.kind} ${remaining}`)}`,
						maxWidth,
					),
				];
			}
			return [truncateToWidth(`${leftPart}  ${style.fg("muted", "quota unavailable")}`, maxWidth)];
		}

		const creditsCount = active.quota?.resetCredits;
		const creditsBadge =
			typeof creditsCount === "number" && creditsCount > 0
				? `  ${style.fg("accent", `✦${creditsCount}`)}`
				: "";

		// Compute fixed width of labels, percentages, reset durations, and separators so bars flex cleanly.
		const windowMeta = windows.map((item) => {
			const label = style.fg("muted", item.label);
			const pct = style.fg(quotaColor(item.remaining), formatPercentLabel(item.remaining));
			const reset = item.reset ? ` ${style.fg("muted", item.reset)}` : "";
			return { ...item, label, pct, reset };
		});

		const fixedWindowWidth = windowMeta.reduce(
			(sum, item) => sum + visibleWidth(item.label) + 1 + 1 + visibleWidth(item.pct) + visibleWidth(item.reset),
			0,
		);
		const sepWidth = Math.max(0, windowMeta.length - 1) * 3;
		const leftWidth = visibleWidth(leftPart);
		const creditsWidth = visibleWidth(creditsBadge);
		const remainingForBars = maxWidth - leftWidth - 2 - fixedWindowWidth - sepWidth - creditsWidth;
		const perBarWidth = Math.min(20, Math.floor(remainingForBars / windowMeta.length));

		if (perBarWidth >= 5) {
			const segments = windowMeta.map((item) => {
				const bar = renderLineBar(item.remaining, perBarWidth, style);
				return `${item.label} ${bar} ${item.pct}${item.reset}`;
			});
			const line = `${leftPart}  ${segments.join("   ")}${creditsBadge}`;
			return [truncateToWidth(line, maxWidth)];
		}

		// Compact fallback for narrow terminals without bars.
		const compactSegments = windowMeta.map(
			(item) => `${item.label} ${item.pct}${item.reset}`,
		);
		const compactLine = `${leftPart}  ${compactSegments.join(style.fg("dim", " · "))}`;
		return [truncateToWidth(compactLine, maxWidth)];
	}
}
