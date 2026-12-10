import {
	createStyle,
	renderBoxFooter,
	renderBoxHeader,
	renderBoxRow,
	spinnerFrame,
	truncateToWidth,
	wrapText,
} from "./format.js";

const LOGIN_SPINNER_INTERVAL_MS = 100;

export class LoginCardController {
	constructor(options = {}) {
		this.alias = options.alias;
		this.intervalMs = options.intervalMs ?? LOGIN_SPINNER_INTERVAL_MS;
		this.event = undefined;
		this.statusText = "Starting ChatGPT Codex login…";
		this.frame = 0;
		this.timer = undefined;
		this.tui = undefined;
		this.disposed = false;
	}

	setEvent(event) {
		this.event = event;
		this.requestRender();
	}

	startTimer() {
		if (this.timer || this.disposed) return;
		this.timer = setInterval(() => {
			this.frame = (this.frame + 1) % 600;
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
		this.startTimer();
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

	buildContentLines(contentWidth, style) {
		const body = [];
		const event = this.event;
		const pushWrapped = (text, color) => {
			for (const line of wrapText(text, contentWidth)) {
				body.push(color ? style.fg(color, line) : line);
			}
		};

		if (!event) {
			body.push(
				truncateToWidth(
					`${style.fg("accent", spinnerFrame(this.frame))} ${style.fg("muted", this.statusText)}`,
					contentWidth,
				),
			);
		} else if (event.type === "device_code") {
			pushWrapped("1. Open in a browser:", "muted");
			pushWrapped(event.verificationUri, "accent");
			body.push(
				truncateToWidth(
					`${style.fg("muted", "2. Code:")} ${style.bold(style.fg("accent", `[ ${event.userCode} ]`))}`,
					contentWidth,
				),
			);
			body.push(
				truncateToWidth(
					`${style.fg("accent", spinnerFrame(this.frame))} ${style.fg("muted", "Waiting for browser authorization…")}`,
					contentWidth,
				),
			);
		} else if (event.type === "auth_url") {
			if (event.instructions) pushWrapped(event.instructions, "muted");
			if (event.url) pushWrapped(event.url, "accent");
			body.push(
				truncateToWidth(
					`${style.fg("accent", spinnerFrame(this.frame))} ${style.fg("muted", "Waiting for login callback…")}`,
					contentWidth,
				),
			);
		} else if (event.type === "info") {
			if (event.message) pushWrapped(event.message, "muted");
			for (const link of event.links ?? []) {
				pushWrapped(`${link.label ?? "Link"}: ${link.url}`, "accent");
			}
			body.push(
				truncateToWidth(
					`${style.fg("accent", spinnerFrame(this.frame))} ${style.fg("muted", "Waiting for authorization…")}`,
					contentWidth,
				),
			);
		} else {
			if (event.message) pushWrapped(event.message, "muted");
			body.push(
				truncateToWidth(
					`${style.fg("accent", spinnerFrame(this.frame))} ${style.fg("muted", "Waiting for authorization…")}`,
					contentWidth,
				),
			);
		}
		return body;
	}

	renderLines(width, style) {
		const maxWidth = Math.max(1, Math.floor(width || 72));
		const aliasSuffix = this.alias ? ` (${this.alias})` : "";

		if (maxWidth < 28) {
			const lines = [
				truncateToWidth(style.bold(`Codex Login${aliasSuffix}`), maxWidth),
				...this.buildContentLines(maxWidth, style),
				truncateToWidth(style.fg("dim", "Esc to cancel"), maxWidth),
			];
			return lines;
		}

		const totalWidth = Math.min(86, maxWidth);
		const innerWidth = totalWidth - 2;
		const contentWidth = Math.max(1, innerWidth - 4);
		const title = `${style.bold("ChatGPT Codex Login")}${style.fg("muted", aliasSuffix)}`;
		const rightTitle = style.fg("dim", "Esc to cancel");
		const body = this.buildContentLines(contentWidth, style);

		return [
			renderBoxHeader(title, rightTitle, innerWidth, style, "borderAccent"),
			...body.map((line) => renderBoxRow(`  ${line}`, innerWidth, style, "borderAccent")),
			renderBoxFooter(innerWidth, style, "borderAccent"),
		];
	}
}
