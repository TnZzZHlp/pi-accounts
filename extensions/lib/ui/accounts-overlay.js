import { asText, maskEmail, sanitizeErrorMessage } from "../credentials.js";
import { formatWindowLength, isQuotaExhausted } from "../quota.js";
import {
	createStyle,
	formatCompactDuration,
	formatPercentLabel,
	padLeft,
	padRight,
	parseKey,
	quotaColor,
	quotaRemainingExact,
	renderBoxDivider,
	renderBoxFooter,
	renderBoxHeader,
	renderBoxRow,
	renderLineBar,
	renderPulseLineBar,
	spinnerFrame,
	truncateToWidth,
	visibleWidth,
	wrapText,
} from "./format.js";

const ANIMATION_INTERVAL_MS = 90;
const MAX_VISIBLE_ACCOUNTS = 5;

function getWindowResetAt(window, now) {
	return (
		window?.resetAt ??
		(window?.resetAfterSeconds === undefined ? undefined : now + window.resetAfterSeconds * 1000)
	);
}

function orderAccounts(accounts) {
	return [...(accounts ?? [])].sort((left, right) => Number(right.active) - Number(left.active));
}

function accountStatusInfo(account, now, style) {
	if (account.active) {
		return {
			icon: style.fg("accent", "●"),
			state: "active",
			ready: !isQuotaExhausted(account.quota) && !account.cooldown,
		};
	}
	if (account.cooldown && account.cooldown.until > now) {
		return { icon: style.fg("warning", "◐"), state: "cooldown", ready: false };
	}
	if (account.quota && isQuotaExhausted(account.quota)) {
		return { icon: style.fg("error", "✕"), state: "exhausted", ready: false };
	}
	return { icon: style.fg("success", "○"), state: "ready", ready: true };
}

function formatExpiryLines(snapshot) {
	const count = snapshot?.resetCredits;
	if (count === undefined) return [];
	if (count === 0) return ["Reset credits: 0 available"];
	const expiries = snapshot.resetCreditExpiries ?? [];
	const items = expiries.map((expiry, index) => {
		let label = "expiry unknown";
		if (expiry === null) label = "does not expire";
		else if (Number.isFinite(expiry)) {
			label = `expires ${new Date(expiry).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`;
		}
		return `#${index + 1} ${label}`;
	});
	if (expiries.length < count) {
		const first = expiries.length + 1;
		items.push(`#${first}${first < count ? `-${count}` : ""} expiry unknown`);
	}
	return [`Reset credits (${count}): ${items.join("  ·  ")}`];
}

export function createAccountsOverlay(options) {
	const {
		tui,
		theme,
		keybindings,
		done,
		initialView,
		actions,
		now = () => Date.now(),
		animationIntervalMs = ANIMATION_INTERVAL_MS,
		initialSelectedAlias,
	} = options;

	const style = createStyle(theme);
	let view = initialView ?? { mode: "auto", accounts: [] };
	let accounts = orderAccounts(view.accounts);
	let selectedIndex = Math.max(
		0,
		initialSelectedAlias
			? accounts.findIndex((account) => account.alias === initialSelectedAlias)
			: 0,
	);
	let scrollOffset = 0;
	let frame = 0;
	let animationTimer;
	let disposed = false;
	let closed = false;
	const refreshingAliases = new Set();
	let busyLabel = "";
	let feedback = undefined; // { text: string, type: "info" | "success" | "warning" | "error" }
	let confirmState = undefined; // { kind: "consume" | "remove", alias: string, accountId?: string, message: string }

	function requestRender() {
		if (!disposed && !closed) tui?.requestRender?.();
	}

	function syncAnimationTimer() {
		const shouldAnimate = !disposed && !closed && (refreshingAliases.size > 0 || Boolean(busyLabel));
		if (shouldAnimate && !animationTimer) {
			animationTimer = setInterval(() => {
				frame = (frame + 1) % 600;
				requestRender();
			}, animationIntervalMs);
			animationTimer.unref?.();
		} else if (!shouldAnimate && animationTimer) {
			clearInterval(animationTimer);
			animationTimer = undefined;
		}
	}

	function syncView(nextView, preserveAlias) {
		const targetAlias = preserveAlias ?? accounts[selectedIndex]?.alias;
		view = nextView ?? { mode: "auto", accounts: [] };
		accounts = orderAccounts(view.accounts);
		if (accounts.length === 0) {
			selectedIndex = 0;
			scrollOffset = 0;
		} else {
			const found = targetAlias ? accounts.findIndex((account) => account.alias === targetAlias) : -1;
			selectedIndex = found >= 0 ? found : Math.min(selectedIndex, accounts.length - 1);
			ensureVisible();
		}
		requestRender();
	}

	function ensureVisible() {
		if (selectedIndex < scrollOffset) scrollOffset = selectedIndex;
		if (selectedIndex >= scrollOffset + MAX_VISIBLE_ACCOUNTS) {
			scrollOffset = selectedIndex - MAX_VISIBLE_ACCOUNTS + 1;
		}
	}

	function setFeedback(text, type = "info") {
		feedback = text ? { text: sanitizeErrorMessage(text), type } : undefined;
		requestRender();
	}

	function reportOutcome(text, type = "info", alwaysNotify = false) {
		const safeText = sanitizeErrorMessage(text);
		if (alwaysNotify || disposed || closed) {
			actions.onNotify?.(safeText, type === "success" ? "info" : type);
		}
		if (!disposed && !closed) {
			feedback = { text: safeText, type };
			requestRender();
		}
	}

	function closeWith(result) {
		if (closed) return;
		closed = true;
		dispose();
		done(result);
	}

	function dispose() {
		disposed = true;
		if (animationTimer) {
			clearInterval(animationTimer);
			animationTimer = undefined;
		}
	}

	async function runRefreshAll() {
		if (accounts.length === 0 || busyLabel) return;
		feedback = undefined;
		for (const account of accounts) refreshingAliases.add(account.alias);
		syncAnimationTimer();
		requestRender();
		try {
			await Promise.all(
				accounts.map(async (account) => {
					try {
						await actions.refreshAccount(account.alias, {
							force: true,
							includeResetCreditDetails: true,
						});
					} finally {
						refreshingAliases.delete(account.alias);
						if (!disposed && !closed) {
							syncView(await actions.getView());
							syncAnimationTimer();
						}
					}
				}),
			);
			if (!disposed && !closed) {
				await actions.onUpdated?.();
				const latest = await actions.getView();
				syncView(latest);
				const errorCount = (latest?.accounts ?? []).filter((account) => Boolean(account.quotaError)).length;
				if (errorCount > 0) {
					setFeedback(`Refreshed with ${errorCount} quota error${errorCount === 1 ? "" : "s"}.`, "warning");
				} else {
					setFeedback("All account quotas refreshed.", "success");
				}
			}
		} catch (error) {
			refreshingAliases.clear();
			syncAnimationTimer();
			setFeedback(sanitizeErrorMessage(error), "error");
		}
	}

	async function runUseSelected() {
		const account = accounts[selectedIndex];
		if (!account || busyLabel) return;
		busyLabel = `Switching to ${account.alias}…`;
		syncAnimationTimer();
		requestRender();
		try {
			await actions.use(account.alias);
			if (!disposed && !closed) {
				syncView(await actions.getView(), account.alias);
				setFeedback(`Pinned account "${account.alias}" (specified mode).`, "success");
			}
		} catch (error) {
			setFeedback(sanitizeErrorMessage(error), "error");
		} finally {
			busyLabel = "";
			syncAnimationTimer();
			requestRender();
		}
	}

	async function runAutoMode() {
		if (busyLabel) return;
		busyLabel = "Selecting best available account…";
		syncAnimationTimer();
		requestRender();
		try {
			const selected = await actions.chooseAuto();
			if (!disposed && !closed) {
				syncView(await actions.getView(), selected?.alias);
				setFeedback(
					selected ? `Auto mode enabled · active "${selected.alias}".` : "Auto mode enabled.",
					"success",
				);
			}
		} catch (error) {
			setFeedback(sanitizeErrorMessage(error), "error");
		} finally {
			busyLabel = "";
			syncAnimationTimer();
			requestRender();
		}
	}

	async function prepareConsumeCredit() {
		const account = accounts[selectedIndex];
		if (!account || busyLabel) return;
		if (actions.isResetCreditInFlight?.()) {
			setFeedback("A reset credit consumption is already in progress.", "warning");
			return;
		}
		refreshingAliases.add(account.alias);
		busyLabel = `Checking reset credits for ${account.alias}…`;
		syncAnimationTimer();
		requestRender();
		try {
			const refreshed = await actions.refreshAccount(account.alias, {
				force: true,
				includeResetCreditDetails: true,
			});
			if (disposed || closed) return;
			syncView(await actions.getView(), account.alias);
			const available = refreshed?.quota?.resetCredits;
			if (available === undefined) {
				setFeedback(`Cannot consume reset credit for "${account.alias}": available count is unknown.`, "warning");
				return;
			}
			if (available <= 0) {
				setFeedback(`Account "${account.alias}" has no reset credits available.`, "warning");
				return;
			}
			confirmState = {
				kind: "consume",
				alias: account.alias,
				accountId: refreshed?.accountId ?? account.accountId,
				message: `Consume 1 reset credit for "${account.alias}" (${available} available)? This is an irreversible remote action.`,
			};
			feedback = undefined;
		} catch (error) {
			setFeedback(sanitizeErrorMessage(error), "error");
		} finally {
			refreshingAliases.delete(account.alias);
			busyLabel = "";
			syncAnimationTimer();
			requestRender();
		}
	}

	async function executeConfirmedAction() {
		const pending = confirmState;
		if (!pending || busyLabel) return;
		confirmState = undefined;
		if (pending.kind === "consume") {
			busyLabel = `Consuming reset credit for ${pending.alias}…`;
			syncAnimationTimer();
			requestRender();
			try {
				const result = await actions.consumeResetCredit(pending.alias, {
					expectedAccountId: pending.accountId,
				});
				if (!disposed && !closed) {
					syncView(await actions.getView(), pending.alias);
				}
				if (!result.consumed) {
					reportOutcome(
						result.reason === "none"
							? `Account "${pending.alias}" has no reset credits available.`
							: `Cannot consume reset credit for "${pending.alias}": available count is unknown.`,
						"warning",
						true,
					);
				} else if (!result.refreshed) {
					reportOutcome(
						`Consumed 1 reset credit for "${pending.alias}", but usage refresh failed: ${sanitizeErrorMessage(result.refreshError)}`,
						"warning",
						true,
					);
				} else {
					reportOutcome(`Consumed 1 reset credit for "${pending.alias}".`, "success", true);
				}
			} catch (error) {
				reportOutcome(sanitizeErrorMessage(error), "error", true);
			} finally {
				busyLabel = "";
				syncAnimationTimer();
				requestRender();
			}
			return;
		}
		if (pending.kind === "remove") {
			busyLabel = `Removing ${pending.alias}…`;
			syncAnimationTimer();
			requestRender();
			try {
				await actions.remove(pending.alias, {
					expectedAccountId: pending.accountId,
				});
				if (!disposed && !closed) {
					syncView(await actions.getView());
				}
				reportOutcome(`Removed Codex account "${pending.alias}".`, "warning", true);
			} catch (error) {
				reportOutcome(sanitizeErrorMessage(error), "error", true);
			} finally {
				busyLabel = "";
				syncAnimationTimer();
				requestRender();
			}
		}
	}

	function matchesBinding(data, id) {
		try {
			return typeof keybindings?.matches === "function" && keybindings.matches(data, id);
		} catch {
			return false;
		}
	}

	function handleInput(data) {
		const key = parseKey(data);
		const isCancel = key.name === "escape" || matchesBinding(data, "tui.select.cancel");
		const isUp = key.name === "up" || key.name === "k" || matchesBinding(data, "tui.select.up");
		const isDown = key.name === "down" || key.name === "j" || matchesBinding(data, "tui.select.down");
		const isConfirm = key.name === "enter" || matchesBinding(data, "tui.select.confirm");

		if (key.name === "ctrl+c") {
			closeWith({ action: "close" });
			return;
		}
		if (confirmState) {
			// Require explicit "y" to confirm irreversible/destructive actions (never Enter).
			if (key.name === "y") {
				void executeConfirmedAction();
				return;
			}
			if (key.name === "n" || isCancel || key.name === "q") {
				const kind = confirmState.kind;
				confirmState = undefined;
				setFeedback(
					kind === "consume" ? "Reset credit consumption cancelled." : "Account removal cancelled.",
					"info",
				);
			}
			return;
		}

		if (isCancel || key.name === "q") {
			closeWith({ action: "close" });
			return;
		}
		if (isUp) {
			if (accounts.length > 0) {
				selectedIndex = (selectedIndex - 1 + accounts.length) % accounts.length;
				ensureVisible();
				requestRender();
			}
			return;
		}
		if (isDown) {
			if (accounts.length > 0) {
				selectedIndex = (selectedIndex + 1) % accounts.length;
				ensureVisible();
				requestRender();
			}
			return;
		}
		if (isConfirm) {
			void runUseSelected();
			return;
		}
		if (key.name === "a") {
			void runAutoMode();
			return;
		}
		if (key.name === "r") {
			void runRefreshAll();
			return;
		}
		if (key.name === "c") {
			void prepareConsumeCredit();
			return;
		}
		if (key.name === "d") {
			const account = accounts[selectedIndex];
			if (!account || busyLabel) return;
			confirmState = {
				kind: "remove",
				alias: account.alias,
				accountId: account.accountId,
				message: `Delete the locally stored OAuth credentials for "${account.alias}"?`,
			};
			feedback = undefined;
			requestRender();
			return;
		}
		if (key.name === "n") {
			const account = accounts[selectedIndex];
			if (!account || busyLabel) return;
			closeWith({ action: "rename", alias: account.alias });
			return;
		}
		if (key.name === "+") {
			if (busyLabel) return;
			closeWith({ action: "add" });
			return;
		}
		if (key.name === "i") {
			if (busyLabel) return;
			closeWith({ action: "import" });
		}
	}

	function handleMouse(event) {
		if (event?.type === "wheel" && accounts.length > 0 && !confirmState) {
			const delta = event.wheelDelta ?? 0;
			if (delta < 0) {
				selectedIndex = Math.max(0, selectedIndex - 1);
			} else if (delta > 0) {
				selectedIndex = Math.min(accounts.length - 1, selectedIndex + 1);
			}
			ensureVisible();
			return { handled: true, render: true };
		}
		return undefined;
	}

	function renderWindowRow(window, fallback, currentNow, innerWidth, isRefreshing) {
		const label = formatWindowLength(window?.windowSeconds, fallback);
		const labelCol = padRight(style.fg("muted", label), 3);
		const prefix = `   ${style.fg("borderMuted", "│")} ${labelCol} `;

		if (isRefreshing) {
			const statusText = style.fg("dim", "refreshing…");
			const barWidth = Math.max(3, innerWidth - visibleWidth(prefix) - visibleWidth(statusText) - 3);
			const pulse = renderPulseLineBar(barWidth, frame, style);
			return `${prefix}${pulse}  ${statusText}`;
		}

		const remaining = quotaRemainingExact(window);
		const pctText = style.fg(quotaColor(remaining), padLeft(formatPercentLabel(remaining), 5));
		const resetAt = getWindowResetAt(window, currentNow);
		const resetText =
			resetAt !== undefined
				? style.fg("muted", padLeft(formatCompactDuration(resetAt - currentNow), 6))
				: "      ";
		const suffix = ` ${pctText} ${resetText} `;
		const barWidth = innerWidth - visibleWidth(prefix) - visibleWidth(suffix);
		if (barWidth < 4) {
			return `${prefix}${pctText}${resetText}`;
		}
		const bar = renderLineBar(remaining, barWidth, style);
		return `${prefix}${bar}${suffix}`;
	}

	function renderAccountBlock(account, isSelected, currentNow, innerWidth) {
		const isRefreshing = refreshingAliases.has(account.alias);
		const status = accountStatusInfo(account, currentNow, style);
		const cursor = isSelected ? style.fg("accent", "▸") : " ";
		const icon = isRefreshing ? style.fg("accent", spinnerFrame(frame)) : status.icon;
		const aliasText = isSelected ? style.bold(style.fg("accent", account.alias)) : style.bold(account.alias);
		const masked = maskEmail(account.email);
		const emailPart = masked ? `  ${style.fg("dim", masked)}` : "";
		const plan = asText(account.quota?.planType)?.slice(0, 16);
		const planPart = plan ? `  ${style.fg("muted", plan)}` : "";
		const credits = account.quota?.resetCredits;
		const rightBadge = isRefreshing
			? style.fg("accent", "syncing…")
			: typeof credits === "number" && credits > 0
				? style.fg("accent", `✦${credits}`)
				: account.active
					? style.fg("accent", "active")
					: "";

		const leftHeader = ` ${cursor} ${icon} ${aliasText}${emailPart}${planPart}`;
		const rightWidth = visibleWidth(rightBadge);
		const gap = Math.max(1, innerWidth - visibleWidth(leftHeader) - rightWidth - 1);
		const headerLine =
			rightBadge && visibleWidth(leftHeader) + rightWidth + 2 <= innerWidth
				? `${leftHeader}${" ".repeat(gap)}${rightBadge} `
				: leftHeader;

		const rows = [headerLine];
		const hasPrimary = account.quota?.primary !== undefined;
		const hasSecondary = account.quota?.secondary !== undefined;

		if (isRefreshing && !hasPrimary && !hasSecondary) {
			rows.push(renderWindowRow(undefined, "5h", currentNow, innerWidth, true));
		} else if (hasPrimary || hasSecondary) {
			if (hasPrimary) rows.push(renderWindowRow(account.quota.primary, "5h", currentNow, innerWidth, isRefreshing));
			if (hasSecondary) rows.push(renderWindowRow(account.quota.secondary, "7d", currentNow, innerWidth, isRefreshing));
		} else if (account.cooldown && account.cooldown.until > currentNow) {
			rows.push(
				`   ${style.fg("borderMuted", "│")} ${style.fg("warning", `${account.cooldown.kind} · resets in ${formatCompactDuration(account.cooldown.until - currentNow)}`)}`,
			);
		} else {
			const safeErr = account.quotaError ? sanitizeErrorMessage(account.quotaError) : undefined;
			rows.push(
				`   ${style.fg("borderMuted", "│")} ${style.fg("muted", safeErr ? `quota unavailable (${safeErr})` : "quota unavailable")}`,
			);
		}

		return rows;
	}

	function renderConfirmationView(totalWidth) {
		const border = confirmState.kind === "remove" ? "error" : "warning";
		const heading = confirmState.kind === "remove" ? "Confirm Removal" : "Confirm Reset Credit";
		if (totalWidth < 28) {
			return [
				truncateToWidth(style.bold(style.fg(border, heading)), totalWidth),
				...wrapText(`! ${confirmState.message}`, totalWidth).map((line) => style.fg(border, line)),
				truncateToWidth("[y] Confirm  [n/Esc] Cancel", totalWidth),
			];
		}
		const innerWidth = totalWidth - 2;
		const contentWidth = Math.max(1, innerWidth - 4);
		const wrapped = wrapText(`! ${confirmState.message}`, contentWidth);
		const lines = [
			renderBoxHeader(style.bold(style.fg(border, heading)), style.fg("dim", confirmState.alias), innerWidth, style, border),
			renderBoxRow("", innerWidth, style, border),
			...wrapped.map((line) => renderBoxRow(`  ${style.fg(border, line)}`, innerWidth, style, border)),
			renderBoxRow("", innerWidth, style, border),
			renderBoxDivider("", innerWidth, style, border),
			renderBoxRow(
				`  ${style.bold(style.fg(border, "[y]"))} Confirm    ${style.fg("muted", "[n / Esc] Cancel")}`,
				innerWidth,
				style,
				border,
			),
			renderBoxFooter(innerWidth, style, border),
		];
		return lines;
	}

	function render(width) {
		const totalWidth = Math.max(1, Math.floor(width || 72));
		if (confirmState) {
			return renderConfirmationView(totalWidth);
		}

		const currentNow = now();
		const mode = view.mode ?? "auto";

		if (totalWidth < 28) {
			const compact = [
				truncateToWidth(style.bold(`Codex (${mode})`), totalWidth),
				...accounts.slice(scrollOffset, scrollOffset + MAX_VISIBLE_ACCOUNTS).map((account, idx) => {
					const prefix = scrollOffset + idx === selectedIndex ? "▸ " : "  ";
					return truncateToWidth(`${prefix}${account.alias}`, totalWidth);
				}),
				truncateToWidth("[Enter]Use [r]Ref [q]Exit", totalWidth),
			];
			return compact;
		}

		const innerWidth = totalWidth - 2;
		const contentWidth = Math.max(1, innerWidth - 4);
		const readyCount = accounts.filter((account) => accountStatusInfo(account, currentNow, style).ready).length;
		const modeColor = mode === "specified" ? "warning" : "accent";
		const modeBadge = style.fg(modeColor, mode === "specified" ? "[PINNED]" : "[AUTO]");
		const summary = style.fg("muted", `${readyCount}/${accounts.length} ready`);

		const lines = [
			renderBoxHeader(
				style.bold("Codex Accounts"),
				`${modeBadge} ${style.fg("dim", "·")} ${summary}`,
				innerWidth,
				style,
				"borderAccent",
			),
		];

		if (accounts.length === 0) {
			lines.push(renderBoxRow("", innerWidth, style));
			for (const msg of wrapText("No managed Codex accounts yet. Press + to sign in or i to import.", contentWidth)) {
				lines.push(renderBoxRow(`  ${style.fg("muted", msg)}`, innerWidth, style));
			}
			lines.push(renderBoxRow("", innerWidth, style));
		} else {
			const visibleSlice = accounts.slice(scrollOffset, scrollOffset + MAX_VISIBLE_ACCOUNTS);
			if (scrollOffset > 0) {
				lines.push(renderBoxRow(style.fg("dim", `  ↑ ${scrollOffset} more above`), innerWidth, style));
			}
			visibleSlice.forEach((account, index) => {
				const realIndex = scrollOffset + index;
				const isSelected = realIndex === selectedIndex;
				const block = renderAccountBlock(account, isSelected, currentNow, innerWidth);
				for (const row of block) {
					const formatted = isSelected ? style.bg("selectedBg", padRight(row, innerWidth)) : row;
					lines.push(renderBoxRow(formatted, innerWidth, style));
				}
				if (index < visibleSlice.length - 1) {
					lines.push(renderBoxRow("", innerWidth, style));
				}
			});
			const remainingBelow = accounts.length - (scrollOffset + visibleSlice.length);
			if (remainingBelow > 0) {
				lines.push(renderBoxRow(style.fg("dim", `  ↓ ${remainingBelow} more below`), innerWidth, style));
			}
		}

		const selected = accounts[selectedIndex];
		if (selected) {
			const detailTitle = `${selected.alias}${selected.active ? " · active" : ""}`;
			lines.push(renderBoxDivider(style.fg("muted", detailTitle), innerWidth, style));
			const detailLines = [];
			for (const expiryLine of formatExpiryLines(selected.quota)) {
				for (const wrapped of wrapText(expiryLine, contentWidth)) {
					detailLines.push(style.fg("muted", wrapped));
				}
			}
			if (selected.cooldown && selected.cooldown.until > currentNow) {
				detailLines.push(
					style.fg(
						"warning",
						`Cooldown (${selected.cooldown.kind}): ${formatCompactDuration(selected.cooldown.until - currentNow)} remaining`,
					),
				);
			}
			if (selected.quotaError) {
				for (const wrapped of wrapText(`Quota check error: ${sanitizeErrorMessage(selected.quotaError)}`, contentWidth)) {
					detailLines.push(style.fg("error", wrapped));
				}
			}
			if (detailLines.length === 0) {
				detailLines.push(style.fg("dim", "Press Enter to pin this account, or [a] for automatic rotation."));
			}
			for (const detail of detailLines) {
				lines.push(renderBoxRow(`  ${detail}`, innerWidth, style));
			}
		}

		if (busyLabel) {
			lines.push(renderBoxDivider("", innerWidth, style));
			lines.push(
				renderBoxRow(
					`  ${style.fg("accent", spinnerFrame(frame))} ${style.fg("muted", busyLabel)}`,
					innerWidth,
					style,
				),
			);
		} else if (feedback) {
			const fbColor =
				feedback.type === "error"
					? "error"
					: feedback.type === "warning"
						? "warning"
						: feedback.type === "success"
							? "success"
							: "muted";
			lines.push(renderBoxDivider("", innerWidth, style));
			for (const wrapped of wrapText(feedback.text, contentWidth)) {
				lines.push(renderBoxRow(`  ${style.fg(fbColor, wrapped)}`, innerWidth, style));
			}
		}

		lines.push(renderBoxDivider("", innerWidth, style));
		const key = (k, label) => `${style.fg("accent", `[${k}]`)} ${style.fg("muted", label)}`;
		const row1 = `  ${key("Enter", "Use")}  ${key("a", "Auto")}  ${key("r", "Refresh")}  ${key("c", "Credit")}`;
		const row2 = `  ${key("n", "Rename")}  ${key("+", "Add")}  ${key("i", "Import")}  ${key("d", "Remove")}  ${key("Esc", "Close")}`;
		lines.push(renderBoxRow(row1, innerWidth, style));
		lines.push(renderBoxRow(row2, innerWidth, style));
		lines.push(renderBoxFooter(innerWidth, style, "borderAccent"));
		return lines;
	}

	return {
		render,
		handleInput,
		handleMouse,
		invalidate() {},
		dispose,
		capturesViewportInput: true,
	};
}
