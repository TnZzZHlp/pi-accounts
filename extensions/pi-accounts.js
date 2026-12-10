import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { AccountManager } from "./lib/account-manager.js";
import { SELECTION_ENTRY_TYPE } from "./lib/account-selection.js";
import { AccountStore } from "./lib/account-store.js";
import {
	formatOpenAiRateLimitStatus,
	isGptModel,
	parseOpenAiRateLimits,
} from "./lib/api-rate-limits.js";
import {
	ACCOUNT_STORE_FILENAME,
	CODEX_API,
	CODEX_PROVIDER,
	LOGIN_WIDGET_KEY,
	PI_AUTH_FILENAME,
	QUOTA_POLL_INTERVAL_MS,
	STATUS_KEY,
} from "./lib/constants.js";
import { asText, maskEmail, sanitizeErrorMessage, validateAlias } from "./lib/credentials.js";
import { BASE_PROVIDER_SYMBOL, createManagedProvider } from "./lib/managed-provider.js";
import { getProcessAccountRuntime } from "./lib/process-state.js";
import {
	formatQuotaDetails,
	formatQuotaStatus,
	formatQuotaStatusBar,
	formatRemainingTime,
} from "./lib/quota.js";
import { createAccountsOverlay } from "./lib/ui/accounts-overlay.js";
import { parseKey } from "./lib/ui/format.js";
import { LoginCardController } from "./lib/ui/login-card.js";
import { StatusWidgetController } from "./lib/ui/status-widget.js";
import { WaitBannerController } from "./lib/ui/wait-banner.js";

const WAIT_WIDGET_KEY = "pi-accounts-wait";

function isRichTui(ctx) {
	return ctx?.mode === "tui" && typeof ctx?.ui?.custom === "function";
}

export function resolvePiAgentDir(env = process.env, home = homedir()) {
	const configured = asText(env.PI_CODING_AGENT_DIR);
	if (!configured) return join(home, ".pi", "agent");
	if (configured === "~") return home;
	if (configured.startsWith("~/") || configured.startsWith("~\\")) {
		return resolve(home, configured.slice(2));
	}
	return isAbsolute(configured) ? configured : resolve(configured);
}

export function isCodexModel(model) {
	return model?.provider === CODEX_PROVIDER && model?.api === CODEX_API;
}

function notify(ctx, message, type = "info") {
	if (ctx.hasUI === false) return;
	ctx.ui.notify(message, type);
}

function activeAccount(view) {
	return view.accounts.find((account) => account.active);
}

function formatAccountStatus(view, now = Date.now()) {
	if (view.accounts.length === 0) return "accounts: /accounts add";
	const active = activeAccount(view);
	const mode = view.mode ?? "auto";
	if (!active) return mode === "specified"
		? "accounts: specified account unavailable; /accounts use or auto"
		: "accounts: no active account selected";
	const quota = formatQuotaStatusBar(active.quota, now);
	if (quota) return `${mode} · ${active.alias} · ${quota}`;
	if (active.cooldown) {
		return `${mode} · ${active.alias} · ${active.cooldown.kind} ${formatRemainingTime(active.cooldown.until - now)}`;
	}
	return `${mode} · ${active.alias} · quota unavailable`;
}

function formatCodexStatus(view, now = Date.now()) {
	const active = activeAccount(view);
	if (!active) return undefined;
	const details = formatQuotaStatus(active.quota, now);
	if (!details) return undefined;
	const identity = [asText(active.email)?.slice(0, 80), asText(active.quota?.planType)?.slice(0, 24)]
		.filter(Boolean)
		.join(", ");
	return `Codex ${active.alias}${identity ? ` (${identity})` : ""}: ${details}`;
}

function modelKey(model) {
	return [model?.provider, model?.api, model?.id].map((value) => String(value ?? "")).join("\u0000");
}

function formatAccountList(view) {
	if (view.accounts.length === 0) return "No managed Codex accounts. Run /accounts add [alias].";
	const lines = view.accounts.map((account) => {
		const marker = account.active ? "*" : " ";
		const identity = maskEmail(account.email);
		const quota = formatQuotaDetails(account.quota);
		const cooldown = account.cooldown
			? `; ${account.cooldown.kind} for ${formatRemainingTime(account.cooldown.until - Date.now())}`
			: "";
		const error = account.quotaError ? `; quota check: ${account.quotaError}` : "";
		return `${marker} ${account.alias}${identity ? ` (${identity})` : ""}: ${quota}${cooldown}${error}`;
	});
	return [`Codex accounts (${view.accounts.length}):`, `Mode: ${view.mode ?? "auto"}`, ...lines].join("\n");
}

function formatTuiAccount(account, now = Date.now()) {
	const marker = account.active ? "*" : " ";
	const identity = maskEmail(account.email);
	const quota = account.quota ? formatQuotaDetails(account.quota, now) : undefined;
	const availability =
		quota ??
		(account.cooldown
			? `${account.cooldown.kind} ${formatRemainingTime(account.cooldown.until - now)}`
			: "quota unavailable");
	return `${marker} ${account.alias}${identity ? ` (${identity})` : ""} · ${availability}`;
}

function formatAuthEvent(event) {
	if (event.type === "auth_url") {
		return [event.instructions, event.url].filter(Boolean);
	}
	if (event.type === "device_code") {
		return [
			"Open this URL in a browser:",
			event.verificationUri,
			`Device code: ${event.userCode}`,
		];
	}
	if (event.type === "info") {
		return [event.message, ...(event.links ?? []).map((link) => `${link.label ?? "Link"}: ${link.url}`)];
	}
	return [event.message];
}

function createLoginInteraction(ctx, controller, loginCard, state = {}) {
	return {
		signal: controller.signal,
		async prompt(prompt) {
			state.inPrompt = true;
			try {
				if (prompt.type === "select") {
					const labels = prompt.options.map((option) =>
						option.description ? `${option.label} — ${option.description}` : option.label,
					);
					const selected = await ctx.ui.select(prompt.message, labels, { signal: prompt.signal });
					if (selected === undefined) throw new Error("Login cancelled");
					const index = labels.indexOf(selected);
					if (index < 0) throw new Error("Login returned an unknown selection");
					return prompt.options[index].id;
				}
				const entered = await ctx.ui.input(prompt.message, prompt.placeholder, { signal: prompt.signal });
				if (entered === undefined) throw new Error("Login cancelled");
				return entered;
			} finally {
				state.inPrompt = false;
			}
		},
		notify(event) {
			if (loginCard) {
				loginCard.setEvent(event);
				return;
			}
			const lines = formatAuthEvent(event).filter(Boolean);
			ctx.ui.setWidget(LOGIN_WIDGET_KEY, lines, { placement: "aboveEditor" });
		},
	};
}

function parseCommand(args) {
	const parts = String(args ?? "")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	return { subcommand: parts.shift()?.toLowerCase(), args: parts };
}

function commandHelp() {
	return [
		"/accounts — open the interactive account manager",
		"/accounts list — list accounts and quota",
		"/accounts add [alias] — sign in to another ChatGPT Codex account",
		"/accounts import [alias] — import Pi's current openai-codex login",
		"/accounts use <alias> — specify one account for this session; wait when its quota is exhausted",
		"/accounts auto — enable automatic account selection for this session",
		"/accounts refresh — refresh quota for every account",
		"/accounts status — show detailed GPT quota status",
		"/accounts rename <old> <new> — rename an alias",
		"/accounts remove <alias> — remove a stored account",
	].join("\n");
}

export function createPiAccountsExtension(options = {}) {
	return function piAccountsExtension(pi) {
		const agentDir = options.agentDir ?? resolvePiAgentDir(options.env, options.home);
		const storePath = options.storePath ?? join(agentDir, ACCOUNT_STORE_FILENAME);
		const authPath = options.authPath ?? join(agentDir, PI_AUTH_FILENAME);
		const store = options.store ?? new AccountStore(storePath);
		let currentContext;
		let baseProvider;
		let pollTimer;
		let shuttingDown = false;
		let apiRateLimits;
		let resetCreditInFlight = false;
		let sessionController;
		let statusWidget;
		let statusWidgetMounted = false;
		let waitBanner;
		let lastActiveAlias;
		let activeRefreshCount = 0;
		const now = () => options.now?.() ?? Date.now();

		function beginRefreshAnimation() {
			activeRefreshCount++;
			statusWidget?.setRefreshing(true);
		}

		function endRefreshAnimation() {
			activeRefreshCount = Math.max(0, activeRefreshCount - 1);
			if (activeRefreshCount === 0) statusWidget?.setRefreshing(false);
		}

		function disposeRichUi(ctx) {
			activeRefreshCount = 0;
			statusWidget?.dispose();
			statusWidget = undefined;
			statusWidgetMounted = false;
			waitBanner?.dispose();
			waitBanner = undefined;
			lastActiveAlias = undefined;
			if (ctx?.hasUI !== false) {
				ctx?.ui?.setWidget?.(WAIT_WIDGET_KEY, undefined);
			}
		}

		const manager =
			options.manager ??
			new AccountManager({
				store,
				authPath,
				runtime: getProcessAccountRuntime(store.path ?? storePath, authPath),
				fetchImpl: options.fetchImpl,
				now: options.now,
				quotaTtlMs: options.quotaTtlMs,
				refreshSkewMs: options.refreshSkewMs,
				onChange: () => {
					if (currentContext && !shuttingDown) void updateAccountStatus(currentContext);
				},
			});

		if (manager.selection) {
			manager.selection.onChange = (selection) => {
				if (currentContext && !shuttingDown) pi.appendEntry?.(SELECTION_ENTRY_TYPE, selection);
			};
		}

		async function updateAccountStatus(ctx) {
			const signal = sessionController?.signal;
			try {
				if (shuttingDown || signal?.aborted || ctx.hasUI === false) return undefined;
				const view = await manager.getView();
				if (shuttingDown || signal?.aborted) return undefined;
				if (isRichTui(ctx)) {
					if (!statusWidget) {
						statusWidget = new StatusWidgetController({ now });
					}
					const nextActive = activeAccount(view)?.alias;
					if (lastActiveAlias && nextActive && lastActiveAlias !== nextActive) {
						statusWidget.notifySwitch(lastActiveAlias, nextActive);
					}
					lastActiveAlias = nextActive;
					statusWidget.setView(view);
					if (!statusWidgetMounted) {
						const controller = statusWidget;
						ctx.ui.setWidget(STATUS_KEY, (tui, theme) => controller.createComponent(tui, theme), {
							placement: "belowEditor",
						});
						ctx.ui.setStatus(STATUS_KEY, undefined);
						statusWidgetMounted = true;
					}
					return undefined;
				}
				const text = formatAccountStatus(view, now());
				if (ctx.mode === "tui") {
					ctx.ui.setWidget(STATUS_KEY, [text], { placement: "belowEditor" });
					ctx.ui.setStatus(STATUS_KEY, undefined);
				} else {
					ctx.ui.setStatus(STATUS_KEY, text);
				}
				return undefined;
			} catch (error) {
				return asText(sanitizeErrorMessage(error))?.slice(0, 200) ?? "unknown account status error";
			}
		}

		function refreshAccountStatusInBackground() {
			const signal = sessionController?.signal;
			if (shuttingDown || signal?.aborted || !currentContext) return;
			const selectionSignal = manager.selection?.signal;
			beginRefreshAnimation();
			void manager.refreshAll({ force: false, signal }).then(() => {
				if (shuttingDown || signal?.aborted || !currentContext) return;
				return updateAccountStatus(currentContext);
			}).catch((error) => {
				if (shuttingDown || signal?.aborted || !currentContext || (selectionSignal?.aborted && error?.name === "AbortError")) return;
				notify(currentContext, `Codex quota refresh failed: ${sanitizeErrorMessage(error)}`, "warning");
			}).finally(() => {
				endRefreshAnimation();
			});
		}

		async function showQuotaStatus(ctx) {
			if (!isGptModel(ctx.model)) {
				notify(ctx, "No GPT model is active.");
				return;
			}
			if (isCodexModel(ctx.model)) {
				await manager.refreshAll({
					force: true,
					signal: ctx.signal,
					includeResetCreditDetails: true,
				});
				const view = await manager.getView();
				const statusError = await updateAccountStatus(ctx);
				const details = formatCodexStatus(view, now());
				if (details) {
					notify(
						ctx,
						statusError ? `${details}\nAccount status error: ${statusError}` : details,
						statusError ? "warning" : "info",
					);
					return;
				}
				notify(ctx, "Codex quota data is unavailable.", "warning");
				return;
			}
			const details =
				apiRateLimits?.modelKey === modelKey(ctx.model)
					? formatOpenAiRateLimitStatus(apiRateLimits.snapshot)
					: undefined;
			notify(
				ctx,
				details ?? "GPT API quota data is unavailable. Send a request to refresh it.",
				details ? "info" : "warning",
			);
		}

		async function refreshModelRegistry(ctx) {
			try {
				await ctx.modelRegistry.refresh({ providers: [CODEX_PROVIDER] });
			} catch {
				// Static built-in models usually need no refresh; auth is re-read per request.
			}
		}

		async function showAccounts(ctx, force = false) {
			if (force) {
				await manager.refreshAll({ force: true, includeResetCreditDetails: true });
			} else {
				const view = await manager.getView();
				await Promise.all(
					view.accounts.map((account) =>
						manager.refreshAccount(account.alias, {
							force: false,
							includeResetCreditDetails: true,
							throwOnError: false,
						}),
					),
				);
			}
			const view = await manager.getView();
			await updateAccountStatus(ctx);
			notify(ctx, formatAccountList(view), view.accounts.some((account) => account.quotaError) ? "warning" : "info");
		}

		async function addAccount(ctx, alias) {
			if (ctx.hasUI === false) throw new Error("/accounts add requires interactive or RPC UI");
			if (alias !== undefined) validateAlias(alias);
			const oauth = baseProvider?.auth?.oauth;
			if (!oauth) throw new Error("OpenAI Codex OAuth is unavailable; run /reload and try again");
			const controller = new AbortController();
			const onSessionAbort = () => controller.abort(new Error("Session closed"));
			sessionController?.signal?.addEventListener("abort", onSessionAbort, { once: true });
			const promptState = { inPrompt: false };
			let unsubscribeInput;
			let loginCard;
			try {
				if (typeof ctx.ui?.onTerminalInput === "function") {
					unsubscribeInput = ctx.ui.onTerminalInput((data) => {
						if (promptState.inPrompt) return undefined;
						const key = parseKey(data);
						if (key.name === "escape" || key.name === "ctrl+c") {
							controller.abort(new Error("Login cancelled"));
							return { consume: true };
						}
						return undefined;
					});
				}
				if (isRichTui(ctx)) {
					loginCard = new LoginCardController({ alias });
					const card = loginCard;
					ctx.ui.setWidget(LOGIN_WIDGET_KEY, (tui, theme) => card.createComponent(tui, theme), {
						placement: "aboveEditor",
					});
				} else {
					ctx.ui.setWidget(LOGIN_WIDGET_KEY, ["Starting ChatGPT Codex login…"], {
						placement: "aboveEditor",
					});
				}
				const credential = await oauth.login(createLoginInteraction(ctx, controller, loginCard, promptState));
				const account = await manager.addCredential(credential, alias);
				await refreshModelRegistry(ctx);
				beginRefreshAnimation();
				await manager.refreshAll({ force: true }).catch(() => undefined).finally(() => endRefreshAnimation());
				await updateAccountStatus(ctx);
				const selected = (await manager.getView()).active === account.alias;
				notify(ctx, `Added${selected ? " and selected" : ""} Codex account "${account.alias}".`);
			} finally {
				sessionController?.signal?.removeEventListener("abort", onSessionAbort);
				unsubscribeInput?.();
				controller.abort();
				loginCard?.dispose();
				ctx.ui.setWidget(LOGIN_WIDGET_KEY, undefined);
			}
		}

		async function selectAccount(ctx, alias) {
			const account = await manager.use(alias);
			await refreshModelRegistry(ctx);
			await updateAccountStatus(ctx);
			notify(
				ctx,
				`Selected Codex account "${account.alias}" (specified mode).`,
			);
			return account;
		}

		async function renameAccount(ctx, oldAlias, newAlias) {
			const account = await manager.rename(oldAlias, newAlias);
			await updateAccountStatus(ctx);
			notify(ctx, `Renamed Codex account to "${account.alias}".`);
			return account;
		}

		async function consumeResetCredit(ctx, alias) {
			if (ctx.hasUI === false) throw new Error("Consuming a reset credit requires interactive or RPC UI");
			if (resetCreditInFlight) {
				notify(ctx, "A reset credit consumption is already in progress.", "warning");
				return;
			}
			resetCreditInFlight = true;
			try {
				const account = await manager.refreshAccount(alias, {
					force: true,
					signal: ctx.signal,
					includeResetCreditDetails: true,
				});
				if (!account) throw new Error(`Unknown account: ${alias}`);
				const available = account.quota?.resetCredits;
				if (available === undefined) {
					notify(ctx, `Cannot consume a reset credit for account "${account.alias}": available count is unknown.`, "warning");
					return;
				}
				if (available <= 0) {
					notify(ctx, `Account "${account.alias}" has no reset credits available.`, "warning");
					return;
				}
				const confirmed = await ctx.ui.confirm(
					"Consume Codex reset credit",
					`Consume one reset credit for account "${account.alias}"? This is an irreversible remote action.`,
				);
				if (!confirmed) {
					notify(ctx, "Reset credit consumption cancelled.");
					return;
				}
				const result = await manager.consumeResetCredit(account.alias, {
					signal: ctx.signal,
					expectedAccountId: account.accountId,
				});
				if (!result.consumed) {
					notify(
						ctx,
						result.reason === "none"
							? `Account "${account.alias}" has no reset credits available.`
							: `Cannot consume a reset credit for account "${account.alias}": available count is unknown.`,
						"warning",
					);
					return;
				}
				await updateAccountStatus(ctx);
				if (!result.refreshed) {
					notify(
						ctx,
						`Consumed one reset credit for account "${account.alias}", but usage refresh failed: ${result.refreshError}`,
						"warning",
					);
					return;
				}
				notify(
					ctx,
					`Consumed one reset credit for account "${account.alias}". ${formatQuotaDetails(result.snapshot, now())}`,
				);
			} finally {
				resetCreditInFlight = false;
			}
		}

		async function removeAccount(ctx, alias) {
			if (ctx.hasUI === false) throw new Error("Removing an account requires interactive or RPC UI");
			const confirmed = await ctx.ui.confirm(
				"Remove Codex account",
				`Delete the locally stored OAuth credentials for "${alias}"?`,
			);
			if (!confirmed) {
				notify(ctx, "Account removal cancelled.");
				return undefined;
			}
			const account = await manager.remove(alias);
			await refreshModelRegistry(ctx);
			await updateAccountStatus(ctx);
			notify(ctx, `Removed Codex account "${account.alias}".`, "warning");
			return account;
		}

		async function showAccountActions(ctx, initialAlias) {
			let alias = initialAlias;
			while (true) {
				const view = await manager.getView();
				const account = view.accounts.find((candidate) => candidate.alias === alias);
				if (!account) return;
				const details = formatQuotaDetails(account.quota, now());
				const choices = [
					...(account.active && view.mode === "specified" ? [] : ["Use this account"]),
					"Consume one reset credit",
					"Rename account",
					"Remove account",
					"Back",
				];
				const choice = await ctx.ui.select(
					`Account "${account.alias}"${account.active ? " (active)" : ""} — ${details}`,
					choices,
				);
				if (choice === undefined || choice === "Back") return;
				if (choice === "Use this account") {
					await selectAccount(ctx, account.alias);
					return;
				}
				if (choice === "Consume one reset credit") {
					await consumeResetCredit(ctx, account.alias);
					continue;
				}
				if (choice === "Rename account") {
					const value = await ctx.ui.input("Rename Codex account", account.alias);
					if (value === undefined || value.trim() === "" || value === account.alias) continue;
					const renamed = await renameAccount(ctx, account.alias, value);
					alias = renamed.alias;
					return;
				}
				if (choice === "Remove account") {
					await removeAccount(ctx, account.alias);
					return;
				}
			}
		}

		async function showRichAccountOverlay(ctx) {
			let selectedAlias;
			while (true) {
				const initialView = await manager.getView();
				const result = await ctx.ui.custom(
					(tui, theme, keybindings, done) =>
						createAccountsOverlay({
							tui,
							theme,
							keybindings,
							done,
							initialView,
							initialSelectedAlias: selectedAlias,
							now,
							actions: {
								getView: () => manager.getView(),
								refreshAccount: (alias, refreshOptions) =>
									manager.refreshAccount(alias, {
										...refreshOptions,
										throwOnError: false,
									}),
								onUpdated: () => updateAccountStatus(ctx),
								use: async (alias) => {
									const account = await manager.use(alias);
									await refreshModelRegistry(ctx);
									await updateAccountStatus(ctx);
									return account;
								},
								chooseAuto: async () => {
									const account = await manager.chooseAuto();
									const refreshedView = await manager.getView();
									await Promise.all(
										refreshedView.accounts.map((candidate) =>
											manager.refreshAccount(candidate.alias, {
												force: false,
												includeResetCreditDetails: true,
												throwOnError: false,
											}),
										),
									);
									await refreshModelRegistry(ctx);
									await updateAccountStatus(ctx);
									return account;
								},
								isResetCreditInFlight: () => resetCreditInFlight,
								onNotify: (message, type) => notify(ctx, message, type),
								consumeResetCredit: async (alias, consumeOptions = {}) => {
									if (resetCreditInFlight) {
										throw new Error("A reset credit consumption is already in progress.");
									}
									resetCreditInFlight = true;
									try {
										const outcome = await manager.consumeResetCredit(alias, {
											signal: ctx.signal,
											expectedAccountId: consumeOptions.expectedAccountId,
										});
										await updateAccountStatus(ctx);
										return outcome;
									} finally {
										resetCreditInFlight = false;
									}
								},
								remove: async (alias, removeOptions = {}) => {
									const removed = await manager.remove(alias, {
										expectedAccountId: removeOptions.expectedAccountId,
									});
									await refreshModelRegistry(ctx);
									await updateAccountStatus(ctx);
									return removed;
								},
							},
						}),
					{
						overlay: true,
						overlayOptions: {
							anchor: "center",
							width: "80%",
							minWidth: 52,
							maxHeight: "85%",
						},
					},
				);
				if (!result || result.action === "close") return;
				try {
					if (result.action === "rename" && result.alias) {
						selectedAlias = result.alias;
						const value = await ctx.ui.input("Rename Codex account", result.alias);
						if (value !== undefined && value.trim() !== "" && value !== result.alias) {
							const renamed = await renameAccount(ctx, result.alias, value);
							selectedAlias = renamed.alias;
						}
						continue;
					}
					if (result.action === "add") {
						const value = await ctx.ui.input("Add Codex account", "optional alias");
						if (value !== undefined) await addAccount(ctx, asText(value));
						continue;
					}
					if (result.action === "import") {
						const value = await ctx.ui.input("Import current Codex login", "optional alias");
						if (value !== undefined) {
							const account = await manager.importCurrent(asText(value), { makeActive: true });
							await updateAccountStatus(ctx);
							selectedAlias = account.alias;
							const selected = (await manager.getView()).active === account.alias;
							notify(ctx, `Imported${selected ? " and selected" : ""} Codex account "${account.alias}".`);
						}
					}
				} catch (error) {
					notify(ctx, sanitizeErrorMessage(error), "error");
				}
			}
		}

		async function showAccountTui(ctx) {
			if (ctx.hasUI === false) throw new Error("The account manager requires TUI or RPC UI");
			const initialView = await manager.getView();
			const accountsToRefresh = initialView.accounts.filter(
				(account) =>
					!account.quota ||
					(account.quota.resetCredits > 0 && account.quota.resetCreditExpiries === undefined),
			);
			if (accountsToRefresh.length > 0) {
				beginRefreshAnimation();
				try {
					await Promise.all(
						accountsToRefresh.map((account) =>
							manager.refreshAccount(account.alias, {
								force: false,
								includeResetCreditDetails: true,
								throwOnError: false,
							}),
						),
					);
				} finally {
					endRefreshAnimation();
				}
				await updateAccountStatus(ctx);
			}
			if (isRichTui(ctx)) {
				await showRichAccountOverlay(ctx);
				return;
			}
			const refreshLabel = "Refresh all quotas";
			const autoLabel = "Auto-select an available account";
			const addLabel = "Add another Codex login";
			const importLabel = "Import Pi's current Codex login";
			const closeLabel = "Close";
			while (true) {
				const view = await manager.getView();
				const orderedAccounts = [...view.accounts].sort(
					(left, right) => Number(right.active) - Number(left.active),
				);
				const accountOptions = new Map(
					orderedAccounts.map((account) => [formatTuiAccount(account, now()), account.alias]),
				);
				const choice = await ctx.ui.select(`Codex account manager (${view.mode ?? "auto"})`, [
					...accountOptions.keys(),
					refreshLabel,
					autoLabel,
					addLabel,
					importLabel,
					closeLabel,
				]);
				if (choice === undefined || choice === closeLabel) return;
				try {
					const alias = accountOptions.get(choice);
					if (alias) {
						await showAccountActions(ctx, alias);
						continue;
					}
					if (choice === refreshLabel) {
						notify(ctx, "Refreshing Codex account quotas…");
						await manager.refreshAll({ force: true, includeResetCreditDetails: true });
						await updateAccountStatus(ctx);
						continue;
					}
					if (choice === autoLabel) {
						const account = await manager.chooseAuto();
						const refreshedView = await manager.getView();
						await Promise.all(
							refreshedView.accounts.map((candidate) =>
								manager.refreshAccount(candidate.alias, {
									force: false,
									includeResetCreditDetails: true,
									throwOnError: false,
								}),
							),
						);
						await refreshModelRegistry(ctx);
						await updateAccountStatus(ctx);
						notify(ctx, `Auto-selected Codex account "${account.alias}".`);
						continue;
					}
					if (choice === addLabel) {
						const value = await ctx.ui.input("Add Codex account", "optional alias");
						if (value !== undefined) await addAccount(ctx, asText(value));
						continue;
					}
					if (choice === importLabel) {
						const value = await ctx.ui.input("Import current Codex login", "optional alias");
						if (value === undefined) continue;
						const account = await manager.importCurrent(asText(value), { makeActive: true });
						await updateAccountStatus(ctx);
						const selected = (await manager.getView()).active === account.alias;
						notify(ctx, `Imported${selected ? " and selected" : ""} Codex account "${account.alias}".`);
					}
				} catch (error) {
					notify(ctx, sanitizeErrorMessage(error), "error");
				}
			}
		}

		async function handleAccountCommand(rawArgs, ctx) {
			currentContext = ctx;
			const parsed = parseCommand(rawArgs);
			try {
				switch (parsed.subcommand) {
					case undefined:
					case "tui":
					case "menu":
					case "manage":
						await showAccountTui(ctx);
						return;
					case "list":
					case "ls":
						await showAccounts(ctx, false);
						return;
					case "status":
						await showQuotaStatus(ctx);
						return;
					case "refresh":
						await showAccounts(ctx, true);
						return;
					case "add":
					case "login":
						if (parsed.args.length > 1) throw new Error("Usage: /accounts add [alias]");
						await addAccount(ctx, parsed.args[0]);
						return;
					case "import": {
						if (parsed.args.length > 1) throw new Error("Usage: /accounts import [alias]");
						const account = await manager.importCurrent(parsed.args[0], { makeActive: true });
						await updateAccountStatus(ctx);
						const selected = (await manager.getView()).active === account.alias;
						notify(ctx, `Imported${selected ? " and selected" : ""} Codex account "${account.alias}".`);
						return;
					}
					case "use": {
						if (parsed.args.length !== 1) throw new Error("Usage: /accounts use <alias>");
						await selectAccount(ctx, parsed.args[0]);
						return;
					}
					case "auto": {
						const account = await manager.chooseAuto();
						await refreshModelRegistry(ctx);
						await updateAccountStatus(ctx);
						notify(ctx, `Auto-selected Codex account "${account.alias}".`);
						return;
					}
					case "rename": {
						if (parsed.args.length !== 2) throw new Error("Usage: /accounts rename <old> <new>");
						await renameAccount(ctx, parsed.args[0], parsed.args[1]);
						return;
					}
					case "remove":
					case "delete": {
						if (parsed.args.length !== 1) throw new Error("Usage: /accounts remove <alias>");
						await removeAccount(ctx, parsed.args[0]);
						return;
					}
					case "help":
					case "--help":
					case "-h":
						notify(ctx, commandHelp());
						return;
					default:
						throw new Error(`Unknown /accounts subcommand: ${parsed.subcommand}\n${commandHelp()}`);
				}
			} catch (error) {
				notify(ctx, sanitizeErrorMessage(error), "error");
			}
		}

		async function getArgumentCompletions(argumentPrefix) {
			const prefix = String(argumentPrefix ?? "");
			const tokens = prefix.trimStart().split(/\s+/);
			const subcommands = [
				"tui",
				"list",
				"refresh",
				"status",
				"add",
				"import",
				"use",
				"auto",
				"rename",
				"remove",
				"help",
			];
			if (tokens.length <= 1 && !prefix.endsWith(" ")) {
				const needle = tokens[0]?.toLowerCase() ?? "";
				return subcommands
					.filter((command) => command.startsWith(needle))
					.map((command) => ({ value: command, label: command }));
			}
			const command = tokens[0]?.toLowerCase();
			if (!["use", "remove", "delete", "rename"].includes(command)) return null;
			const view = await manager.getView();
			const needle = (tokens.at(-1) ?? "").toLocaleLowerCase("en-US");
			return view.accounts
				.filter((account) => account.alias.toLocaleLowerCase("en-US").startsWith(needle))
				.map((account) => ({ value: account.alias, label: account.alias }));
		}

		const commandOptions = {
			description: "Manage multiple ChatGPT Codex accounts and quota failover",
			getArgumentCompletions,
			handler: handleAccountCommand,
		};
		pi.registerCommand("accounts", commandOptions);

		pi.on("session_start", async (_event, ctx) => {
			sessionController?.abort();
			disposeRichUi(ctx);
			const controller = new AbortController();
			sessionController = controller;
			shuttingDown = false;
			currentContext = ctx;
			apiRateLimits = undefined;
			const provider = ctx.modelRegistry.getProvider(CODEX_PROVIDER);
			if (!provider) {
				notify(ctx, "pi-accounts could not find Pi's openai-codex provider.", "error");
				return;
			}
			baseProvider = provider[BASE_PROVIDER_SYMBOL] ?? provider;
			try {
				manager.setProvider(baseProvider);
				await manager.restoreSelection(ctx);
				if (controller.signal.aborted) return;
				await manager.initialize({ checkQuota: true });
				if (controller.signal.aborted) return;
				pi.registerProvider(createManagedProvider(baseProvider, manager, {
					signal: controller.signal,
					onWait: (plan) => {
						if (shuttingDown || controller.signal.aborted || !currentContext || currentContext.hasUI === false) return;
						if (isRichTui(currentContext)) {
							if (plan) {
								if (!waitBanner) {
									waitBanner = new WaitBannerController({ now });
									const banner = waitBanner;
									currentContext.ui.setWidget(WAIT_WIDGET_KEY, (tui, theme) => banner.createComponent(tui, theme), {
										placement: "aboveEditor",
									});
								}
								waitBanner.setPlan(plan);
								currentContext.ui.setStatus(WAIT_WIDGET_KEY, undefined);
							} else {
								waitBanner?.dispose();
								waitBanner = undefined;
								currentContext.ui.setWidget(WAIT_WIDGET_KEY, undefined);
								currentContext.ui.setStatus(WAIT_WIDGET_KEY, undefined);
							}
							return;
						}
						currentContext.ui.setStatus(WAIT_WIDGET_KEY, plan
							? `Codex waiting: ${plan.alias} · ${formatRemainingTime(plan.until - now())} · ${plan.knownReset ? "expected reset" : "next quota check"} ${new Date(plan.until).toLocaleString()} · Esc to cancel`
							: undefined);
					},
				}));
				await refreshModelRegistry(ctx);
				if (controller.signal.aborted) return;
				await updateAccountStatus(ctx);
				if (controller.signal.aborted) return;
				if (pollTimer) clearInterval(pollTimer);
				pollTimer = setInterval(refreshAccountStatusInBackground, options.pollIntervalMs ?? QUOTA_POLL_INTERVAL_MS);
				pollTimer.unref?.();
			} catch (error) {
				if (controller.signal.aborted) return;
				notify(ctx, `pi-accounts initialization failed: ${error instanceof Error ? error.message : String(error)}`, "error");
				await updateAccountStatus(ctx);
			}
		});

		pi.on("session_tree", async (_event, ctx) => {
			currentContext = ctx;
			await manager.restoreSelection(ctx);
			await manager.initialize({ checkQuota: true });
			await updateAccountStatus(ctx);
		});

		pi.on("before_agent_start", async (_event, ctx) => {
			currentContext = ctx;
			if (!isCodexModel(ctx.model)) return;
			try {
				await manager.ensureReady({ checkQuota: true, signal: ctx.signal });
				await updateAccountStatus(ctx);
			} catch (error) {
				notify(ctx, error instanceof Error ? error.message : String(error), "warning");
			}
		});

		pi.on("model_select", async (_event, ctx) => {
			currentContext = ctx;
			apiRateLimits = undefined;
			await updateAccountStatus(ctx);
		});

		pi.on("after_provider_response", (event, ctx) => {
			currentContext = ctx;
			if (ctx.hasUI === false || !isGptModel(ctx.model) || isCodexModel(ctx.model)) return;
			const snapshot = parseOpenAiRateLimits(event.headers);
			if (snapshot) apiRateLimits = { modelKey: modelKey(ctx.model), snapshot };
		});

		pi.on("agent_end", (_event, ctx) => {
			currentContext = ctx;
			if (isCodexModel(ctx.model)) refreshAccountStatusInBackground();
		});

		pi.on("session_shutdown", (_event, ctx) => {
			shuttingDown = true;
			currentContext = undefined;
			sessionController?.abort();
			apiRateLimits = undefined;
			if (pollTimer) clearInterval(pollTimer);
			pollTimer = undefined;
			disposeRichUi(ctx);
			if (ctx.hasUI !== false) {
				ctx.ui.setStatus(WAIT_WIDGET_KEY, undefined);
				ctx.ui.setWidget(LOGIN_WIDGET_KEY, undefined);
				if (ctx.mode === "tui") ctx.ui.setWidget(STATUS_KEY, undefined);
				ctx.ui.setStatus(STATUS_KEY, undefined);
			}
		});

		return { manager };
	};
}

export default createPiAccountsExtension();
