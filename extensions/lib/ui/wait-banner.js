import {
	createStyle,
	formatPreciseCountdown,
	renderBoxFooter,
	renderBoxHeader,
	renderBoxRow,
	renderPulseLineBar,
	spinnerFrame,
	truncateToWidth,
	visibleWidth,
} from "./format.js";

const WAIT_ANIMATION_INTERVAL_MS = 100;

export class WaitBannerController {
	constructor(options = {}) {
		this.now = options.now ?? (() => Date.now());
		this.intervalMs = options.intervalMs ?? WAIT_ANIMATION_INTERVAL_MS;
		this.plan = undefined;
		this.frame = 0;
		this.timer = undefined;
		this.tui = undefined;
		this.disposed = false;
	}

	setPlan(plan) {
		this.plan = plan;
		if (plan) {
			this.startTimer();
		} else {
			this.stopTimer();
		}
		this.requestRender();
	}

	startTimer() {
		if (this.timer || this.disposed) return;
		this.timer = setInterval(() => {
			this.frame = (this.frame + 1) % 1000;
			this.requestRender();
		}, this.intervalMs);
		this.timer.unref?.();
	}

	stopTimer() {
		if (!this.timer) return;
		clearInterval(this.timer);
		this.timer = undefined;
	}

	requestRender() {
		if (!this.disposed) this.tui?.requestRender?.();
	}

	dispose() {
		this.disposed = true;
		this.stopTimer();
		this.tui = undefined;
	}

	createComponent(tui, theme) {
		this.tui = tui;
		const style = createStyle(theme);
		const controller = this;
		if (this.plan) this.startTimer();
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
		if (!this.plan) return [];
		const maxWidth = Math.max(1, Math.floor(width || 72));
		const currentNow = this.now();
		const remainingMs = Math.max(0, this.plan.until - currentNow);
		const countdown = formatPreciseCountdown(remainingMs);
		const targetClock = new Date(this.plan.until).toLocaleTimeString(undefined, {
			hour: "2-digit",
			minute: "2-digit",
		});
		const reason = this.plan.knownReset ? `expected reset at ${targetClock}` : `next quota check at ${targetClock}`;

		if (maxWidth < 28) {
			return [
				truncateToWidth(
					`${style.fg("warning", spinnerFrame(this.frame))} ${this.plan.alias} ${countdown}`,
					maxWidth,
				),
				truncateToWidth(style.fg("dim", "Esc to cancel"), maxWidth),
			];
		}

		const totalWidth = Math.min(86, maxWidth);
		const innerWidth = totalWidth - 2;
		const title = `${style.fg("warning", spinnerFrame(this.frame))} ${style.bold("Codex Quota Wait")}`;
		const rightTitle = style.fg("dim", "Esc to cancel");

		const infoRow = `  ${style.bold(this.plan.alias)} ${style.fg("dim", "·")} ${style.fg("warning", countdown)} ${style.fg("dim", "·")} ${style.fg("muted", reason)}`;
		const labelRight = style.fg("dim", "waiting…");
		const pulseWidth = Math.max(3, innerWidth - 4 - visibleWidth(labelRight) - 2);
		const pulse = renderPulseLineBar(pulseWidth, this.frame, style, { color: "warning" });
		const barRow = `  ${pulse}  ${labelRight}`;

		return [
			renderBoxHeader(title, rightTitle, innerWidth, style, "warning"),
			renderBoxRow(infoRow, innerWidth, style, "warning"),
			renderBoxRow(barRow, innerWidth, style, "warning"),
			renderBoxFooter(innerWidth, style, "warning"),
		];
	}
}
