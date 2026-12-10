import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { sanitizeErrorMessage } from "../extensions/lib/credentials.js";
import { createAccountsOverlay } from "../extensions/lib/ui/accounts-overlay.js";
import {
	BAR_HALF,
	BAR_HEAVY,
	BAR_LIGHT,
	createStyle,
	formatCompactDuration,
	formatPercentLabel,
	parseKey,
	quotaColor,
	renderLineBar,
	renderPulseLineBar,
	stripAnsi,
	truncateToWidth,
	visibleWidth,
	wrapText,
} from "../extensions/lib/ui/format.js";
import { LoginCardController } from "../extensions/lib/ui/login-card.js";
import { StatusWidgetController } from "../extensions/lib/ui/status-widget.js";
import { WaitBannerController } from "../extensions/lib/ui/wait-banner.js";
import { createPiAccountsExtension } from "../extensions/pi-accounts.js";
import { createCredential, NOW, quotaPayload } from "./helpers.js";

function createTagTheme() {
	return {
		fg(color, text) {
			return `<${color}>${text}</${color}>`;
		},
		bg(color, text) {
			return `[bg:${color}]${text}[/bg]`;
		},
		bold(text) {
			return `<b>${text}</b>`;
		},
	};
}

function createPlainTheme() {
	return {
		fg: (_color, text) => text,
		bg: (_color, text) => text,
		bold: (text) => text,
	};
}

test("renders fine single-horizontal-line progress bars with half-cell precision and semantic colors", () => {
	const plain = createStyle(createPlainTheme());
	const tagged = createStyle(createTagTheme());

	assert.equal(renderLineBar(0, 10, plain), BAR_LIGHT.repeat(10));
	assert.equal(renderLineBar(100, 10, plain), BAR_HEAVY.repeat(10));
	// Tiny non-zero quota still renders a visible leading half-bar instead of looking empty.
	assert.equal(renderLineBar(1, 10, plain), BAR_HALF + BAR_LIGHT.repeat(9));
	// Strictly below 100% does not look completely full.
	assert.equal(renderLineBar(99, 10, plain), BAR_HEAVY.repeat(9) + BAR_HALF);
	// 38.8% across 20 cells = 40 half-steps -> ~16 half-steps -> 8 heavy + 12 light.
	const bar388 = renderLineBar(38.8, 20, plain);
	assert.equal(visibleWidth(bar388), 20);
	assert.equal(bar388, BAR_HEAVY.repeat(8) + BAR_LIGHT.repeat(12));
	// Half-step example: 37.5% across 20 cells = 15 half-steps -> 7 heavy + 1 half + 12 light.
	assert.equal(renderLineBar(37.5, 20, plain), BAR_HEAVY.repeat(7) + BAR_HALF + BAR_LIGHT.repeat(12));

	// Semantic color thresholds
	assert.equal(quotaColor(72), "success");
	assert.equal(quotaColor(38.8), "warning");
	assert.equal(quotaColor(12), "error");
	assert.equal(quotaColor(0), "error");
	assert.match(renderLineBar(38.8, 10, tagged), /<warning>━+<\/warning>/);
	assert.match(renderLineBar(72, 10, tagged), /<success>━+/);

	// Pulse line bar keeps exact width
	const pulse = renderPulseLineBar(16, 4, plain);
	assert.equal(visibleWidth(pulse), 16);
	assert.equal(pulse.includes(BAR_HEAVY), true);
	assert.equal(pulse.includes(BAR_LIGHT), true);

	// Percent & duration formatting
	assert.equal(formatPercentLabel(38.8), "38.8%");
	assert.equal(formatPercentLabel(72), "72%");
	assert.equal(formatCompactDuration(2 * 86_400_000 + 15 * 3_600_000), "2d15h");
	assert.equal(formatCompactDuration(4 * 3_600_000 + 3 * 60_000), "4h3m");
	assert.equal(truncateToWidth("abcdefghij", 6), "abcde…");
});

test("status widget renders responsive single-line bars, refresh spinner, and switch transition", async () => {
	let renders = 0;
	const tui = { requestRender: () => { renders++; } };
	const controller = new StatusWidgetController({
		now: () => NOW,
		spinnerIntervalMs: 20,
		switchBannerMs: 40,
	});
	const component = controller.createComponent(tui, createPlainTheme());
	try {
		controller.setView({
			mode: "auto",
			active: "work",
			accounts: [
				{
					alias: "work",
					active: true,
					quota: {
						primary: { usedPercent: 28, windowSeconds: 5 * 3600, resetAt: NOW + 4 * 3600_000 + 3 * 60_000 },
						secondary: { usedPercent: 61.2, windowSeconds: 7 * 86400, resetAt: NOW + 2 * 86400_000 + 15 * 3600_000 },
						resetCredits: 2,
					},
				},
			],
		});

		const wide = component.render(104)[0];
		assert.ok(visibleWidth(wide) <= 104);
		assert.match(wide, /AUTO work/);
		assert.match(wide, /5h [━╼─]+ 72% 4h3m/);
		assert.match(wide, /7d [━╼─]+ 38\.8% 2d15h/);
		assert.match(wide, /✦2/);

		const narrow = component.render(44)[0];
		assert.ok(visibleWidth(narrow) <= 44);
		assert.match(narrow, /AUTO work/);
		assert.equal(narrow.includes(BAR_HEAVY), false);

		controller.notifySwitch("work", "personal");
		const switched = component.render(104)[0];
		assert.match(switched, /⇄ AUTO work ➔ personal/);

		controller.setRefreshing(true);
		const beforeRenders = renders;
		await new Promise((resolve) => setTimeout(resolve, 65));
		assert.ok(renders > beforeRenders);
		controller.setRefreshing(false);
	} finally {
		component.dispose();
	}
});

test("accounts overlay supports navigation, single-line bars, refresh, and inline confirmations", async () => {
	const state = {
		mode: "auto",
		active: "alpha",
		accounts: [
			{
				alias: "alpha",
				email: "alpha@example.com",
				active: true,
				quota: {
					planType: "Plus",
					primary: { usedPercent: 28, windowSeconds: 5 * 3600, resetAt: NOW + 4 * 3600_000 },
					secondary: { usedPercent: 61.2, windowSeconds: 7 * 86400, resetAt: NOW + 2 * 86400_000 + 15 * 3600_000 },
					resetCredits: 1,
					resetCreditExpiries: [null],
				},
			},
			{
				alias: "beta",
				email: "beta@example.com",
				active: false,
				quota: {
					planType: "Pro",
					primary: { usedPercent: 100, windowSeconds: 5 * 3600, resetAt: NOW + 18 * 60_000 },
					secondary: { usedPercent: 30, windowSeconds: 7 * 86400, resetAt: NOW + 3 * 86400_000 },
					resetCredits: 2,
					resetCreditExpiries: [Date.parse("2033-05-20T12:00:00Z"), null],
				},
			},
		],
	};

	const calls = { use: [], auto: 0, refresh: [], consume: [], remove: [] };
	let resolved;
	const overlay = createAccountsOverlay({
		tui: { requestRender() {} },
		theme: createPlainTheme(),
		done: (result) => { resolved = result; },
		initialView: structuredClone(state),
		now: () => NOW,
		actions: {
			getView: async () => structuredClone(state),
			refreshAccount: async (alias) => {
				calls.refresh.push(alias);
				return structuredClone(state.accounts.find((a) => a.alias === alias));
			},
			use: async (alias) => {
				calls.use.push(alias);
				state.mode = "specified";
				state.active = alias;
				for (const account of state.accounts) account.active = account.alias === alias;
				return state.accounts.find((a) => a.alias === alias);
			},
			chooseAuto: async () => {
				calls.auto++;
				state.mode = "auto";
				return state.accounts[0];
			},
			consumeResetCredit: async (alias) => {
				calls.consume.push(alias);
				return { consumed: true, refreshed: true, snapshot: state.accounts[1].quota };
			},
			remove: async (alias) => {
				calls.remove.push(alias);
				state.accounts = state.accounts.filter((a) => a.alias !== alias);
			},
		},
	});

	try {
		const rendered = overlay.render(76);
		for (const line of rendered) {
			assert.equal(visibleWidth(line), 76);
		}
		const joined = rendered.join("\n");
		assert.match(joined, /Codex Accounts/);
		assert.match(joined, /5h\s+[━╼─]+\s+72%/);
		assert.match(joined, /7d\s+[━╼─]+\s+38\.8%\s+2d15h/);
		assert.match(joined, /Reset credits \(1\): #1 does not expire/);

		// Navigate down to beta and pin it
		overlay.handleInput("\x1b[B");
		overlay.handleInput("\r");
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(calls.use, ["beta"]);

		// Switch back to auto (focus follows newly selected alpha), then move to beta
		overlay.handleInput("a");
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(calls.auto, 1);
		overlay.handleInput("\x1b[B");

		// Consume reset credit on beta: cancel first, then confirm
		overlay.handleInput("c");
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.match(overlay.render(76).join("\n"), /Confirm Reset Credit/);
		overlay.handleInput("n");
		assert.deepEqual(calls.consume, []);

		overlay.handleInput("c");
		await new Promise((resolve) => setTimeout(resolve, 10));
		overlay.handleInput("y");
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(calls.consume, ["beta"]);

		// Refresh all
		overlay.handleInput("r");
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.ok(calls.refresh.includes("alpha"));
		assert.ok(calls.refresh.includes("beta"));

		// Close with Escape
		overlay.handleInput("\x1b");
		assert.deepEqual(resolved, { action: "close" });
	} finally {
		overlay.dispose();
	}
});

test("wait banner and login card render cleanly with animations and dispose timers", async () => {
	let waitRenders = 0;
	const waitBanner = new WaitBannerController({ now: () => NOW, intervalMs: 20 });
	const waitComponent = waitBanner.createComponent({ requestRender: () => { waitRenders++; } }, createPlainTheme());
	waitBanner.setPlan({ alias: "backup", until: NOW + 17 * 60_000 + 42_000, knownReset: true });
	try {
		const lines = waitComponent.render(72);
		assert.equal(lines.length, 4);
		assert.match(lines.join("\n"), /Codex Quota Wait/);
		assert.match(lines.join("\n"), /backup · 17:42/);
		assert.match(lines.join("\n"), /[━╼─]+/);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(waitRenders > 0);
	} finally {
		waitComponent.dispose();
	}

	const loginCard = new LoginCardController({ alias: "personal", intervalMs: 20 });
	const loginComponent = loginCard.createComponent({ requestRender() {} }, createPlainTheme());
	try {
		loginCard.setEvent({
			type: "device_code",
			verificationUri: "https://example.test/device",
			userCode: "ABCD-EFGH",
		});
		const text = stripAnsi(loginComponent.render(72).join("\n"));
		assert.match(text, /ChatGPT Codex Login \(personal\)/);
		assert.match(text, /\[ ABCD-EFGH \]/);
		assert.match(text, /https:\/\/example\.test\/device/);
	} finally {
		loginComponent.dispose();
	}
});

test("integrates rich TUI status widget and overlay when ctx.ui.custom is available", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-accounts-rich-tui-"));
	const alpha = createCredential("alpha", { email: "alpha@example.com" });
	await writeFile(join(agentDir, "auth.json"), JSON.stringify({ "openai-codex": alpha }), { mode: 0o600 });

	const events = new Map();
	const commands = new Map();
	const widgets = new Map();
	let overlayOpened = false;
	const ctx = {
		mode: "tui",
		hasUI: true,
		model: { provider: "openai-codex", id: "gpt-test", api: "openai-codex-responses" },
		modelRegistry: {
			getProvider: () => ({
				id: "openai-codex",
				auth: { oauth: { async refresh(cred) { return cred; } } },
				getModels: () => [],
				stream() { throw new Error("unused"); },
				streamSimple() { throw new Error("unused"); },
			}),
			refresh: async () => ({}),
		},
		ui: {
			setStatus() {},
			notify() {},
			setWidget(key, content, options) {
				widgets.set(key, { content, options });
			},
			async custom(factory, options) {
				overlayOpened = true;
				assert.equal(options?.overlay, true);
				return await new Promise((resolve) => {
					const comp = factory({ requestRender() {} }, createPlainTheme(), {}, resolve);
					const lines = comp.render(76);
					assert.match(lines.join("\n"), /Codex Accounts/);
					assert.match(lines.join("\n"), /alpha/);
					comp.handleInput("\x1b");
				});
			},
		},
	};

	try {
		createPiAccountsExtension({
			agentDir,
			now: () => NOW,
			quotaTtlMs: 0,
			pollIntervalMs: 60 * 60_000,
			fetchImpl: async () => ({ ok: true, status: 200, json: async () => quotaPayload(20, 61.2) }),
		})({
			on: (name, handler) => events.set(name, handler),
			registerCommand: (name, command) => commands.set(name, command),
			registerProvider() {},
		});

		await events.get("session_start")({}, ctx);
		const statusEntry = widgets.get("pi-accounts");
		assert.equal(typeof statusEntry.content, "function");
		assert.deepEqual(statusEntry.options, { placement: "belowEditor" });
		const statusComp = statusEntry.content({ requestRender() {} }, createPlainTheme());
		const statusLine = statusComp.render(100)[0];
		assert.match(statusLine, /AUTO alpha/);
		assert.match(statusLine, /38\.8%/);
		statusComp.dispose();

		await commands.get("accounts").handler("", ctx);
		assert.equal(overlayOpened, true);
	} finally {
		events.get("session_shutdown")?.({}, ctx);
		await rm(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	}
});

test("sanitizes OAuth tokens from errors and parses Kitty/CSI-u keys", () => {
	const raw = 'Token response failed: {"access_token":"secret-abc-123","refresh_token":"ref-xyz-999"} Authorization: Bearer tok_1234567890 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature123456';
	const safe = sanitizeErrorMessage(new Error(raw));
	assert.equal(safe.includes("secret-abc-123"), false);
	assert.equal(safe.includes("ref-xyz-999"), false);
	assert.equal(safe.includes("tok_1234567890"), false);
	assert.equal(safe.includes("signature123456"), false);
	assert.match(safe, /"access_token":"\[redacted\]"/);
	assert.match(safe, /"refresh_token":"\[redacted\]"/);
	assert.match(safe, /Bearer \[redacted\]/);
	assert.match(safe, /\[redacted-token\]/);

	assert.equal(parseKey("\x1b[27u").name, "escape");
	assert.equal(parseKey("\x1b[13u").name, "enter");
	assert.equal(parseKey("\x1b[121u").name, "y");
	assert.equal(parseKey("\x1b[99;5u").name, "ctrl+c");
	assert.equal(parseKey("\x1b[1;5A").name, "up");
	assert.equal(parseKey("\x1b[1;1:1A").name, "up");
	assert.equal(parseKey("\x1b[1;1:1B").name, "down");
	assert.equal(parseKey("\x1b[1;1:2B").name, "down");
	assert.equal(parseKey("\x1b[1;1:3B").name, "unknown");
	assert.equal(parseKey("\x1b[61:43;2u").name, "+");

	const longUrl = "https://auth.openai.com/oauth/authorize?client_id=abc&redirect_uri=http://localhost:1455/callback&state=very_long_state_value_1234567890";
	const wrapped = wrapText(longUrl, 36);
	assert.ok(wrapped.every((line) => visibleWidth(line) <= 36));
	assert.equal(wrapped.join(""), longUrl);
});

test("all UI components obey narrow render(width) contract and stop rendering after dispose", async () => {
	const theme = createPlainTheme();
	for (const width of [24, 30]) {
		let statusRenders = 0;
		const statusCtrl = new StatusWidgetController({ now: () => NOW, spinnerIntervalMs: 15 });
		const statusComp = statusCtrl.createComponent({ requestRender: () => { statusRenders++; } }, theme);
		statusCtrl.setView({
			mode: "auto",
			active: "work",
			accounts: [{ alias: "work", active: true, quota: { primary: { usedPercent: 30, windowSeconds: 18000 } } }],
		});
		for (const line of statusComp.render(width)) assert.ok(visibleWidth(line) <= width);
		statusCtrl.setRefreshing(true);
		statusComp.dispose();
		const frozenStatus = statusRenders;
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(statusRenders, frozenStatus);

		let waitRenders = 0;
		const waitCtrl = new WaitBannerController({ now: () => NOW, intervalMs: 15 });
		const waitComp = waitCtrl.createComponent({ requestRender: () => { waitRenders++; } }, theme);
		waitCtrl.setPlan({ alias: "work", until: NOW + 60_000, knownReset: true });
		for (const line of waitComp.render(width)) assert.ok(visibleWidth(line) <= width);
		waitComp.dispose();
		const frozenWait = waitRenders;
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(waitRenders, frozenWait);

		let loginRenders = 0;
		const loginCtrl = new LoginCardController({ alias: "work", intervalMs: 15 });
		const loginComp = loginCtrl.createComponent({ requestRender: () => { loginRenders++; } }, theme);
		const authUrl = "https://auth.openai.com/authorize?state=1234567890abcdefghijklmnopqrstuvwxyz";
		loginCtrl.setEvent({ type: "auth_url", instructions: "Open URL:", url: authUrl });
		const loginLines = loginComp.render(width);
		for (const line of loginLines) assert.ok(visibleWidth(line) <= width);
		// Full auth URL must remain intact across wrapped lines (never truncated with ellipsis).
		const reconstructed = loginLines.map((l) => l.replace(/[│╭╮╰╯─]/g, "").trim()).join("");
		assert.equal(reconstructed.includes(authUrl), true);
		loginComp.dispose();
		const frozenLogin = loginRenders;
		await new Promise((resolve) => setTimeout(resolve, 40));
		assert.equal(loginRenders, frozenLogin);

		const overlay = createAccountsOverlay({
			tui: { requestRender() {} },
			theme,
			done() {},
			initialView: { mode: "auto", accounts: [{ alias: "work", active: true }] },
			actions: {},
			now: () => NOW,
		});
		for (const line of overlay.render(width)) assert.ok(visibleWidth(line) <= width);
		overlay.dispose();
	}
});

test("overlay uses dedicated confirmation view, ignores Enter, binds accountId, and reports refresh errors", async () => {
	const accounts = Array.from({ length: 5 }, (_, i) => ({
		alias: `acct-${i + 1}`,
		accountId: `id-${i + 1}`,
		email: `user${i + 1}@example.com`,
		active: i === 0,
		quota: {
			primary: { usedPercent: 50, windowSeconds: 5 * 3600, resetAt: NOW + 3600_000 },
			secondary: { usedPercent: 50, windowSeconds: 7 * 86400, resetAt: NOW + 86400_000 },
			resetCredits: 1,
		},
		quotaError: i === 1 ? "Codex quota request failed (503)" : undefined,
	}));
	const consumeCalls = [];
	const notified = [];
	const overlay = createAccountsOverlay({
		tui: { requestRender() {} },
		theme: createPlainTheme(),
		done() {},
		initialView: { mode: "auto", accounts },
		now: () => NOW,
		actions: {
			getView: async () => ({ mode: "auto", accounts }),
			refreshAccount: async (alias) => accounts.find((a) => a.alias === alias),
			onNotify: (message, type) => notified.push({ message, type }),
			consumeResetCredit: async (alias, opts) => {
				consumeCalls.push({ alias, expectedAccountId: opts?.expectedAccountId });
				return { consumed: true, refreshed: true, snapshot: accounts[0].quota };
			},
		},
	});
	try {
		// Refresh with one account having quotaError should report warning, not all refreshed.
		overlay.handleInput("r");
		await new Promise((resolve) => setTimeout(resolve, 15));
		assert.match(overlay.render(64).join("\n"), /Refreshed with 1 quota error/);

		// Trigger reset credit confirmation with 5 accounts: view must switch to compact confirmation dialog.
		overlay.handleInput("c");
		await new Promise((resolve) => setTimeout(resolve, 15));
		const confirmLines = overlay.render(52);
		assert.ok(confirmLines.length <= 10);
		for (const line of confirmLines) assert.equal(visibleWidth(line), 52);
		const confirmText = confirmLines.map((line) => line.replace(/[│╭╮╰╯─]/g, "").trim()).join(" ");
		assert.match(confirmText, /Confirm Reset Credit/);
		assert.match(confirmText, /irreversible remote action/);

		// Enter must NOT confirm irreversible action.
		overlay.handleInput("\r");
		await new Promise((resolve) => setTimeout(resolve, 15));
		assert.equal(consumeCalls.length, 0);

		// Explicit 'y' confirms with bound accountId and notifies outcome.
		overlay.handleInput("y");
		await new Promise((resolve) => setTimeout(resolve, 15));
		assert.deepEqual(consumeCalls, [{ alias: "acct-1", expectedAccountId: "id-1" }]);
		assert.equal(notified.some((n) => /Consumed 1 reset credit/.test(n.message)), true);
	} finally {
		overlay.dispose();
	}
});

test("RPC mode never invokes ctx.ui.custom or component widget factories and Esc aborts login", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "pi-accounts-rpc-"));
	const alpha = createCredential("alpha", { email: "alpha@example.com" });
	await writeFile(join(agentDir, "auth.json"), JSON.stringify({ "openai-codex": alpha }), { mode: 0o600 });

	const events = new Map();
	const commands = new Map();
	let customCalls = 0;
	let widgetFactoryCalls = 0;
	let terminalHandler;
	let loginAborted = false;

	const ctx = {
		mode: "rpc",
		hasUI: true,
		model: { provider: "openai-codex", id: "gpt-test", api: "openai-codex-responses" },
		modelRegistry: {
			getProvider: () => ({
				id: "openai-codex",
				auth: {
					oauth: {
						async refresh(c) { return c; },
						async login(interaction) {
							return await new Promise((_resolve, reject) => {
								interaction.signal.addEventListener("abort", () => {
									loginAborted = true;
									reject(new Error("Login cancelled"));
								});
							});
						},
					},
				},
				getModels: () => [],
				stream() { throw new Error("unused"); },
				streamSimple() { throw new Error("unused"); },
			}),
			refresh: async () => ({}),
		},
		ui: {
			setStatus() {},
			notify() {},
			setWidget(_key, content) {
				if (typeof content === "function") widgetFactoryCalls++;
			},
			onTerminalInput(handler) {
				terminalHandler = handler;
				return () => { terminalHandler = undefined; };
			},
			async custom() {
				customCalls++;
				throw new Error("RPC mode must not call custom()");
			},
			async select() {
				return "Close";
			},
		},
	};

	try {
		createPiAccountsExtension({
			agentDir,
			now: () => NOW,
			quotaTtlMs: 0,
			pollIntervalMs: 60 * 60_000,
			fetchImpl: async () => ({ ok: true, status: 200, json: async () => quotaPayload(20, 30) }),
		})({
			on: (name, handler) => events.set(name, handler),
			registerCommand: (name, command) => commands.set(name, command),
			registerProvider() {},
		});

		await events.get("session_start")({}, ctx);
		await commands.get("accounts").handler("", ctx);
		assert.equal(customCalls, 0);
		assert.equal(widgetFactoryCalls, 0);

		const loginPromise = commands.get("accounts").handler("add beta", ctx);
		await new Promise((resolve) => setTimeout(resolve, 15));
		assert.equal(typeof terminalHandler, "function");
		const res = terminalHandler("\x1b");
		assert.deepEqual(res, { consume: true });
		await loginPromise;
		assert.equal(loginAborted, true);
		assert.equal(terminalHandler, undefined);
	} finally {
		events.get("session_shutdown")?.({}, ctx);
		await rm(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	}
});
