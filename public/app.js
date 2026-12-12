(() => {
  const $ = (selector) => document.querySelector(selector);
  const commonCurrencies = ["USD", "PKR", "INR", "EUR", "GBP", "AED", "SAR", "CAD", "AUD", "JPY", "CNY"];
  const state = { user: null, workspace: null, wallets: [], recurring: [], envelopes: [], envelopeCategories: [], goals: [], debts: [], bankLines: [], bankImports: [], closedMonths: [], investments: [], taxMappings: [], currencyDigits: null, currentDebtScheduleId: null };
  let liveRateRequestId = 0;
  let rateEditedDuringRequest = false;
  const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const loginView = $("#login-view");
  const dashboard = $("#dashboard-view");
  const navigationLinks = [...document.querySelectorAll(".dashboard-nav-link")];
  for (const toggle of document.querySelectorAll("[data-password-toggle]")) {
    const input = document.getElementById(toggle.dataset.passwordToggle);
    if (!input) continue;
    toggle.addEventListener("click", () => {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const direction = input.selectionDirection;
      const visible = input.type === "password";
      input.type = visible ? "text" : "password";
      toggle.textContent = visible ? "Hide" : "Show";
      toggle.setAttribute("aria-label", `${visible ? "Hide" : "Show"} password`);
      toggle.setAttribute("aria-pressed", String(visible));
      input.focus({ preventScroll: true });
      if (start !== null && end !== null) input.setSelectionRange(start, end, direction);
    });
  }
  function updateNavigation() {
    const availableLinks = navigationLinks.filter((link) => {
      const target = document.getElementById(link.dataset.target);
      link.hidden = !target || Boolean(target.closest("[hidden]"));
      return !link.hidden;
    });
    if (!availableLinks.length || dashboard.hidden) return;
    const focusLine = window.scrollY + Math.max(100, window.innerHeight * 0.2);
    let activeLink = availableLinks[0];
    for (const link of availableLinks) {
      const target = document.getElementById(link.dataset.target);
      if (target.getBoundingClientRect().top + window.scrollY <= focusLine) activeLink = link;
    }
    for (const link of navigationLinks) {
      if (link === activeLink) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
  }
  for (const link of navigationLinks) {
    link.addEventListener("click", () => {
      const target = document.getElementById(link.dataset.target);
      if (!target || target.closest("[hidden]")) return;
      link.setAttribute("aria-current", "true");
      for (const otherLink of navigationLinks) {
        if (otherLink !== link) otherLink.removeAttribute("aria-current");
      }
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }
  window.addEventListener("scroll", updateNavigation, { passive: true });
  window.addEventListener("resize", updateNavigation);
  const setError = (message) => {
    const banner = $("#error-banner");
    banner.textContent = message;
    banner.hidden = !message;
  };
  function localDateInputValue(date = new Date()) {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
  }
  async function api(path, options = {}) {
    const response = await fetch(`/api${path}`, {
      ...options,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...options.headers }
    });
    if (response.status === 204) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error?.message || `Request failed (${response.status})`);
    return data;
  }
  function currencyPrecision(currency) {
    const digits = state.currencyDigits?.[currency];
    if (!Number.isInteger(digits)) throw new Error(`Currency metadata for ${currency} is unavailable. Refresh and try again.`);
    return digits;
  }
  function currencyScale(currency) {
    return 10 ** currencyPrecision(currency);
  }
  function toMinorUnits(value, currency) {
    return Math.round(Number(value) * currencyScale(currency));
  }
  function fromMinorUnits(value, currency) {
    return (value / currencyScale(currency)).toFixed(currencyPrecision(currency));
  }
  function setAmountPrecision(selector, currency) {
    const input = $(selector);
    if (!input || !currency) return;
    const step = (1 / currencyScale(currency)).toString();
    input.step = step;
    input.min = step;
  }
  async function loadCurrencyMetadata() {
    if (state.currencyDigits) return;
    const data = await api("/currencies");
    state.currencyDigits = Object.fromEntries(data.currencies.map((currency) => [currency.code, currency.digits]));
    const options = $("#iso-currency-list");
    options.replaceChildren();
    for (const currency of data.currencies) {
      const option = document.createElement("option");
      option.value = currency.code;
      option.label = `${currency.code} — ${currency.name}`;
      options.append(option);
    }
    for (const selector of ["#register-primary-currency", "#workspace-base-currency"]) {
      const select = $(selector);
      const previous = select.value || "USD";
      select.replaceChildren();
      for (const currency of data.currencies) {
        const option = document.createElement("option");
        option.value = currency.code;
        option.textContent = `${currency.code} — ${currency.name}`;
        select.append(option);
      }
      if (data.currencies.some((currency) => currency.code === previous)) select.value = previous;
    }
  }
  function showSession() {
    loginView.hidden = true;
    dashboard.hidden = false;
    $("#session-actions").hidden = false;
    $("#role-label").textContent = state.user.role;
    const displayName = state.user.name || state.user.username;
    $("#profile-name").textContent = displayName;
    $("#welcome-copy").textContent = `Welcome, ${displayName}`;
    $("#onboarding-panel").hidden = Boolean(state.user.onboardingCompleted);
    const auditor = state.user.role === "auditor";
    $("#auditor-section").hidden = !auditor && state.user.role !== "owner";
    $("#transactions-module").hidden = auditor;
    $("#wallet-section").hidden = auditor;
    $("#operations-section").hidden = auditor;
    $("#transaction-section").hidden = auditor;
    $("#domain-section").hidden = false;
    $("#month-controls").hidden = state.user.role !== "owner";
    $("#owner-tools").hidden = state.user.role !== "owner";
    $("#wallet-form").hidden = state.user.role !== "owner" && state.user.role !== "member";
    $("#workspace-settings-form").hidden = state.user.role !== "owner";
    for (const selector of [
      "#conversion-form", "#recurring-form", "#run-recurring-button", "#envelope-form",
      "#goal-form", "#goal-movement-form", "#debt-form", "#bank-import-form",
      "#investment-form", "#investment-price-form", "#investment-sale-form"
    ]) {
      $(selector).hidden = auditor;
    }
    $("#tax-map-form").hidden = state.user.role !== "owner";
    $("#rate-form").hidden = state.user.role !== "owner";
    updateNavigation();
    refresh().then(() => loadLiveConversionRate());
  }
  function money(amount, currency) {
    const digits = currencyPrecision(currency);
    return new Intl.NumberFormat(undefined, {
      style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits
    }).format(amount / currencyScale(currency));
  }
  function addTextCell(row, text, className = "") {
    const cell = document.createElement("td");
    cell.textContent = text;
    if (className) cell.className = className;
    row.append(cell);
    return cell;
  }
  function fillWalletOptions(preferPrimary = false) {
    const activeWallets = state.wallets.filter((wallet) => !wallet.is_archived);
    for (const selector of [
      "#wallet-select", "#from-wallet", "#to-wallet", "#conversion-source",
      "#recurring-wallet", "#goal-wallet", "#debt-wallet", "#bank-wallet", "#investment-wallet"
    ]) {
      const select = $(selector);
      if (!select) continue;
      const previous = select.value;
      select.replaceChildren();
      for (const wallet of activeWallets) {
        const option = document.createElement("option");
        option.value = wallet.id;
        option.textContent = `${wallet.name} (${wallet.currency})`;
        select.append(option);
      }
      if (!preferPrimary && [...select.options].some((option) => option.value === previous)) {
        select.value = previous;
      } else {
        const defaultWallet = selector === "#to-wallet"
          ? activeWallets.find((wallet) => wallet.id !== state.workspace?.primaryWalletId)
          : activeWallets.find((wallet) => wallet.id === state.workspace?.primaryWalletId);
        if (defaultWallet) select.value = String(defaultWallet.id);
      }
    }
    refreshConversionTargets();
    const source = activeWallets.find((wallet) => wallet.id === Number($("#conversion-source").value));
    if (source) setAmountPrecision("#conversion-amount", source.currency);
    $("#transaction-kind").dispatchEvent(new Event("change"));
    const recurringWallet = activeWallets.find((wallet) => wallet.id === Number($("#recurring-wallet").value));
    if (recurringWallet) setAmountPrecision("#recurring-amount", recurringWallet.currency);
    const goalWallet = activeWallets.find((wallet) => wallet.id === Number($("#goal-wallet").value));
    if (goalWallet) setAmountPrecision("#goal-movement-amount", goalWallet.currency);
    const debtWallet = activeWallets.find((wallet) => wallet.id === Number($("#debt-wallet").value));
    if (debtWallet) setAmountPrecision("#debt-principal", debtWallet.currency);
    const investmentWallet = activeWallets.find((wallet) => wallet.id === Number($("#investment-wallet").value));
    if (investmentWallet) setAmountPrecision("#investment-price", investmentWallet.currency);
    setAmountPrecision("#goal-target", $("#goal-currency").value);
    setAmountPrecision("#envelope-limit", $("#envelope-currency").value);
  }
  function refreshConversionTargets() {
    const source = $("#conversion-source");
    const target = $("#conversion-target");
    if (!source || !target) return;
    const selected = state.wallets.find((wallet) => wallet.id === Number(source.value) && !wallet.is_archived);
    const currentTarget = target.value;
    target.replaceChildren();
    const currencies = [...new Set([...commonCurrencies, ...state.wallets.filter((wallet) => !wallet.is_archived).map((wallet) => wallet.currency)])]
      .filter((currency) => !selected || currency !== selected.currency);
    for (const currency of currencies) {
      const option = document.createElement("option");
      option.value = currency;
      option.textContent = currency;
      target.append(option);
    }
    if ([...target.options].some((option) => option.value === currentTarget)) target.value = currentTarget;
  }
  async function loadLiveConversionRate() {
    const requestId = ++liveRateRequestId;
    const source = state.wallets.find((wallet) => wallet.id === Number($("#conversion-source").value));
    const targetCurrency = $("#conversion-target").value;
    const rateInput = $("#conversion-rate");
    const status = $("#conversion-rate-status");
    if (!source || !targetCurrency || source.currency === targetCurrency) {
      rateInput.value = "";
      status.textContent = "";
      $("#conversion-preview").textContent = "";
      return;
    }
    rateEditedDuringRequest = false;
    rateInput.value = "";
    status.textContent = "Fetching live rate…";
    $("#conversion-preview").textContent = "";
    try {
      const result = await api(`/fx/rate?from=${encodeURIComponent(source.currency)}&to=${encodeURIComponent(targetCurrency)}`);
      if (requestId !== liveRateRequestId) return;
      if (!rateEditedDuringRequest) rateInput.value = String(result.rate);
      status.textContent = rateEditedDuringRequest ? "Live rate loaded; keeping your entered rate." : "Live rate loaded. You can edit it before converting.";
    } catch (error) {
      if (requestId !== liveRateRequestId) return;
      status.textContent = `Live rate unavailable (${error.message}). Enter a rate manually to continue.`;
    }
    updateConversionPreview();
  }
  function updateConversionPreview() {
    const amount = Number($("#conversion-amount").value);
    const rate = Number($("#conversion-rate").value);
    const targetCurrency = $("#conversion-target").value;
    const preview = $("#conversion-preview");
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(rate) || rate <= 0 || !targetCurrency) {
      preview.textContent = "";
      return;
    }
    const digits = currencyPrecision(targetCurrency);
    preview.textContent = `Estimated amount: ${new Intl.NumberFormat(undefined, {
      style: "currency", currency: targetCurrency, minimumFractionDigits: digits, maximumFractionDigits: digits
    }).format(amount * rate)}`;
  }
  function refreshGoalWallets() {
    const goal = (state.goals || []).find((item) => item.id === $("#goal-select").value);
    const select = $("#goal-wallet");
    const previous = select.value;
    select.replaceChildren();
    for (const wallet of state.wallets.filter((item) => !item.is_archived && (!goal || item.currency === goal.currency))) {
      const option = document.createElement("option");
      option.value = wallet.id;
      option.textContent = `${wallet.name} (${wallet.currency})`;
      select.append(option);
    }
    if ([...select.options].some((option) => option.value === previous)) select.value = previous;
    const wallet = state.wallets.find((entry) => entry.id === Number(select.value));
    if (wallet) setAmountPrecision("#goal-movement-amount", wallet.currency);
  }
  async function refreshWallets(preferPrimary = false) {
    const data = await api("/wallets");
    const workspaceData = await api("/workspace/settings");
    state.wallets = data.wallets;
    const previousBaseCurrency = state.workspace?.baseCurrency;
    state.workspace = workspaceData.settings;
    if (previousBaseCurrency !== state.workspace.baseCurrency) {
      $("#wallet-currency").value = state.workspace.baseCurrency;
      $("#rate-from").value = state.workspace.baseCurrency;
      $("#rate-to").value = state.workspace.baseCurrency === "EUR" ? "USD" : "EUR";
      $("#envelope-currency").value = state.workspace.baseCurrency;
      $("#goal-currency").value = state.workspace.baseCurrency;
      setAmountPrecision("#envelope-limit", state.workspace.baseCurrency);
      setAmountPrecision("#goal-target", state.workspace.baseCurrency);
    }
    const list = $("#wallet-list");
    list.replaceChildren();
    for (const wallet of state.wallets) {
      const card = document.createElement("article");
      card.className = "wallet-card";
      const title = document.createElement("h3");
      title.textContent = wallet.name;
      title.classList.add("wallet-heading");
      if (wallet.is_primary) {
        const badge = document.createElement("span");
        badge.className = "wallet-badge";
        badge.textContent = "Primary";
        title.append(badge);
      }
      if (wallet.is_archived) {
        const badge = document.createElement("span");
        badge.className = "wallet-badge wallet-badge-archived";
        badge.textContent = "Archived";
        title.append(badge);
      }
      const balance = document.createElement("span");
      balance.className = "wallet-balance";
      balance.textContent = money(wallet.balance_minor, wallet.currency);
      const currency = document.createElement("span");
      currency.className = "wallet-currency";
      currency.textContent = wallet.currency;
      card.append(title, balance, currency);
      if (!wallet.is_archived && !wallet.is_primary) {
        card.append(makeButton("Remove wallet", "archive-wallet", String(wallet.id), "button button-danger"));
      }
      list.append(card);
    }
    const primarySelect = $("#primary-wallet-select");
    const previousPrimary = primarySelect.value;
    primarySelect.replaceChildren();
    for (const wallet of state.wallets.filter((item) => !item.is_archived)) {
      const option = document.createElement("option");
      option.value = wallet.id;
      option.textContent = `${wallet.name} (${wallet.currency})`;
      primarySelect.append(option);
    }
    const primaryWallet = state.wallets.find((wallet) => wallet.id === state.workspace.primaryWalletId && !wallet.is_archived);
    if (primaryWallet) {
      primarySelect.value = preferPrimary || ![...primarySelect.options].some((option) => option.value === previousPrimary)
        ? String(primaryWallet.id) : previousPrimary;
      $("#primary-wallet-name").value = primaryWallet.name;
    }
    $("#workspace-base-currency").value = state.workspace.baseCurrency;
    fillWalletOptions(preferPrimary);
  }
  function makeButton(text, action, id, className = "button button-quiet") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = text;
    button.dataset.action = action;
    button.dataset.id = id;
    return button;
  }
  function appendEmpty(container, message) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = message;
    container.append(empty);
  }
  function appendStatementTable(container, title, headers, rows) {
    const panel = document.createElement("article");
    panel.className = "panel form-panel";
    const heading = document.createElement("h3");
    heading.textContent = title;
    panel.append(heading);
    if (!rows.length) {
      appendEmpty(panel, "No activity for this month.");
      container.append(panel);
      return;
    }
    const wrapper = document.createElement("div");
    wrapper.className = "table-wrap";
    const table = document.createElement("table");
    const caption = document.createElement("caption");
    caption.className = "sr-only";
    caption.textContent = title;
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const header of headers) {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = header;
      headRow.append(cell);
    }
    head.append(headRow);
    const body = document.createElement("tbody");
    for (const values of rows) {
      const row = document.createElement("tr");
      for (const value of values) addTextCell(row, value);
      body.append(row);
    }
    table.append(caption, head, body);
    wrapper.append(table);
    panel.append(wrapper);
    container.append(panel);
  }
  async function loadMonthlyStatements() {
    const yearMonth = $("#statement-month").value;
    if (!yearMonth) throw new Error("Choose a month to generate statements.");
    const report = await api(`/statements/monthly/${encodeURIComponent(yearMonth)}`);
    const output = $("#statement-output");
    output.replaceChildren();
    $("#statement-status").textContent = `As of ${report.asOfDate}. Trial balance ${report.trialBalance.balanced ? "is balanced" : "is out of balance"}.`;
    appendStatementTable(output, "Trial balance", ["Account", "Type", "Currency", "Debit balance", "Credit balance"],
      report.trialBalance.rows.map((row) => [
        `${row.code} · ${row.name}`, row.type, row.currency,
        money(row.debitBalanceMinor, row.currency), money(row.creditBalanceMinor, row.currency)
      ]));
    appendStatementTable(output, "Income statement / Statement of activity", ["Account", "Type", "Currency", "Amount"],
      report.incomeStatement.rows.map((row) => [
        `${row.code} · ${row.name}`, row.type, row.currency, money(row.amountMinor, row.currency)
      ]));
    appendStatementTable(output, "Balance sheet / Account summary", ["Account", "Type", "Currency", "Balance"],
      report.balanceSheet.rows.map((row) => [
        `${row.code} · ${row.name}`, row.type, row.currency, money(row.balanceMinor, row.currency)
      ]));
    for (const total of report.balanceSheet.totals) {
      const summary = document.createElement("p");
      summary.className = total.balanced ? "muted" : "error-message";
      summary.textContent = `${total.currency} assets ${money(total.assetsMinor, total.currency)} · liabilities and equity ${money(total.liabilitiesAndEquityMinor, total.currency)} · ${total.balanced ? "balanced" : "out of balance"}`;
      output.append(summary);
    }
  }
  async function loadTaxSummary() {
    const yearMonth = $("#tax-summary-month").value;
    if (!yearMonth) throw new Error("Choose a month for the tax summary.");
    const result = await api(`/tax-summary/${encodeURIComponent(yearMonth)}`);
    const container = $("#tax-summary");
    container.replaceChildren();
    for (const row of result.rows) {
      const item = document.createElement("div");
      item.className = "domain-row";
      const label = document.createElement("strong");
      label.textContent = `${row.category} · ${row.bucket.replaceAll("_", " ")}`;
      const amount = document.createElement("span");
      amount.textContent = `${money(row.amountMinor, row.currency)} · ${row.transactionCount} transaction(s)`;
      item.append(label, amount);
      container.append(item);
    }
    for (const total of result.totalsByCurrency) {
      const summary = document.createElement("p");
      summary.className = "muted";
      summary.textContent = `${total.currency} deductible ${money(total.deductibleExpenseMinor, total.currency)} · non-deductible ${money(total.nonDeductibleExpenseMinor, total.currency)} · taxable income ${money(total.taxableIncomeMinor, total.currency)} · tax-exempt income ${money(total.taxExemptIncomeMinor, total.currency)}`;
      container.append(summary);
    }
    if (!result.rows.length) appendEmpty(container, "No mapped tax activity for this month.");
  }
  async function refreshMonthClosures() {
    const result = await api("/months");
    state.closedMonths = result.closedMonths;
    const list = $("#closed-month-list");
    list.replaceChildren();
    for (const closed of state.closedMonths) {
      const item = document.createElement("div");
      item.className = "domain-row";
      const month = document.createElement("strong");
      month.textContent = closed.yearMonth;
      const date = document.createElement("span");
      date.textContent = `Closed ${new Date(closed.closedAt).toLocaleString()}`;
      item.append(month, date);
      list.append(item);
    }
    if (!state.closedMonths.length) appendEmpty(list, "No months are closed.");
    const selectedMonth = $("#statement-month").value;
    const isClosed = state.closedMonths.some((closed) => closed.yearMonth === selectedMonth);
    $("#close-month-button").disabled = isClosed;
    $("#reopen-month-button").disabled = !isClosed;
  }
  async function refreshDomain() {
    const [rates, recurring, envelopes, categories, goals, debts, bankLines, bankImports, investments, taxMappings] = await Promise.all([
      api("/exchange-rates"),
      api(`/recurring?search=${encodeURIComponent($("#recurring-search").value)}`),
      api(`/budget-envelopes?search=${encodeURIComponent($("#envelope-search").value)}&period=${encodeURIComponent($("#envelope-period-filter").value)}`),
      api("/budget-envelope-categories"),
      api("/goals"),
      api(`/debts?search=${encodeURIComponent($("#debt-search").value)}`),
      api(`/bank-reconciliation/lines?search=${encodeURIComponent($("#bank-line-search").value)}&status=${encodeURIComponent($("#bank-line-status").value)}`),
      api("/bank-reconciliation/imports"),
      api("/investments"),
      api("/tax-categories")
    ]);
    state.investments = investments.investments;
    state.taxMappings = taxMappings.mappings;
    state.envelopeCategories = categories.categories;
    const categoryOptions = $("#budget-category-options");
    categoryOptions.replaceChildren();
    for (const category of state.envelopeCategories) {
      const option = document.createElement("option");
      option.value = category;
      categoryOptions.append(option);
    }
    const rateList = $("#rate-list");
    rateList.replaceChildren();
    for (const rate of rates.rates) {
      const item = document.createElement("div");
      item.className = "domain-row";
      const label = document.createElement("strong");
      label.textContent = `${rate.from_currency}/${rate.to_currency}`;
      const value = document.createElement("span");
      value.textContent = `${Number(rate.rate).toFixed(8)} · effective ${rate.effective_date}`;
      item.append(label, value);
      rateList.append(item);
    }
    if (!rates.rates.length) appendEmpty(rateList, "No dated rates are available yet.");

    state.recurring = recurring.rules;
    const rules = $("#recurring-list");
    rules.replaceChildren();
    for (const rule of state.recurring) {
      const item = document.createElement("article");
      item.className = "domain-card";
      const title = document.createElement("strong");
      title.textContent = rule.name;
      const detail = document.createElement("p");
      detail.className = "muted";
      const wallet = state.wallets.find((entry) => entry.id === rule.walletId);
      detail.textContent = `${rule.frequency} ${rule.kind} · ${money(rule.amountMinor, wallet?.currency || "USD")} · next ${rule.nextRunDate} · ${rule.status}`;
      const actions = document.createElement("div");
      actions.className = "form-actions";
      actions.append(makeButton("Preview", "preview-rule", rule.id));
      if (state.user.role !== "auditor") {
        actions.append(makeButton("Edit", "edit-rule", rule.id));
        actions.append(makeButton(rule.status === "paused" ? "Resume" : "Pause", rule.status === "paused" ? "resume-rule" : "pause-rule", rule.id));
      }
      item.append(title, detail, actions);
      rules.append(item);
    }
    if (!state.recurring.length) appendEmpty(rules, "No recurring rules match this search.");

    state.envelopes = envelopes.envelopes;
    const envelopeList = $("#envelope-list");
    envelopeList.replaceChildren();
    for (const envelope of state.envelopes) {
      const item = document.createElement("article");
      item.className = "domain-card";
      const title = document.createElement("strong");
      title.textContent = `${envelope.name} · ${envelope.category}`;
      const detail = document.createElement("p");
      detail.className = "muted";
      detail.textContent = `${envelope.period_month} · spent ${money(envelope.spent_minor, envelope.currency)} of ${money(envelope.limit_minor, envelope.currency)} · remaining ${money(envelope.remaining_minor, envelope.currency)} · ${envelope.status.replace("_", " ")}`;
      item.append(title, detail);
      if (state.user.role !== "auditor") item.append(makeButton("Edit envelope", "edit-envelope", envelope.id));
      envelopeList.append(item);
    }
    if (!state.envelopes.length) appendEmpty(envelopeList, "No envelopes match these filters.");

    state.goals = goals.goals;
    const goalList = $("#goal-list");
    const goalSelect = $("#goal-select");
    goalList.replaceChildren();
    goalSelect.replaceChildren();
    for (const goal of goals.goals) {
      const item = document.createElement("article");
      item.className = "domain-card";
      const title = document.createElement("strong");
      title.textContent = goal.name;
      const detail = document.createElement("p");
      detail.className = "muted";
      detail.textContent = `${money(goal.saved_minor, goal.currency)} of ${money(goal.target_minor, goal.currency)} · ${goal.progress_percent}% · ${goal.status}${goal.target_date ? ` · target ${goal.target_date}` : ""}`;
      const progress = document.createElement("progress");
      progress.max = 100;
      progress.value = goal.progress_percent;
      progress.setAttribute("aria-label", `${goal.name} savings progress`);
      item.append(title, detail, progress);
      goalList.append(item);
      const option = document.createElement("option");
      option.value = goal.id;
      option.textContent = `${goal.name} (${goal.currency})`;
      goalSelect.append(option);
    }
    refreshGoalWallets();
    if (!goals.goals.length) appendEmpty(goalList, "No savings goals yet.");

    state.debts = debts.debts;
    const debtList = $("#debt-list");
    debtList.replaceChildren();
    for (const debt of state.debts) {
      const item = document.createElement("article");
      item.className = "domain-card";
      const title = document.createElement("strong");
      title.textContent = debt.name;
      const detail = document.createElement("p");
      detail.className = "muted";
      detail.textContent = `${debt.currency} · original ${money(debt.principalMinor, debt.currency)} · remaining ${money(debt.balanceMinor, debt.currency)} · ${debt.remainingInstallments} installment(s) left${debt.nextDueDate ? ` · next due ${debt.nextDueDate}` : " · paid in full"}`;
      const actions = document.createElement("div");
      actions.className = "form-actions";
      actions.append(makeButton("View schedule", "view-debt-schedule", debt.id));
      if (state.user.role !== "auditor" && debt.remainingInstallments > 0) {
        actions.append(makeButton("Pay next installment", "pay-debt-installment", debt.id, "button button-secondary"));
      }
      item.append(title, detail, actions);
      debtList.append(item);
    }
    if (!state.debts.length) appendEmpty(debtList, "No debts match this search.");

    const importList = $("#bank-import-list");
    importList.replaceChildren();
    state.bankImports = bankImports.imports;
    for (const imported of bankImports.imports) {
      const item = document.createElement("div");
      item.className = "domain-row";
      const title = document.createElement("strong");
      title.textContent = `${imported.walletName} (${imported.currency})`;
      const detail = document.createElement("span");
      detail.textContent = `${imported.importedRows} new · ${imported.duplicateRows} duplicate · ${new Date(imported.importedAt).toLocaleString()}`;
      item.append(title, detail);
      if (state.user.role !== "auditor") {
        const remove = makeButton("Delete import", "delete-bank-import", imported.id);
        remove.setAttribute("aria-label", `Delete ${imported.totalRows} statement line(s) from ${imported.walletName} import`);
        item.append(remove);
      }
      importList.append(item);
    }
    if (!bankImports.imports.length) appendEmpty(importList, "No statements imported yet.");

    state.bankLines = bankLines.lines;
    const bankLineList = $("#bank-line-list");
    bankLineList.replaceChildren();
    for (const line of state.bankLines) {
      const item = document.createElement("article");
      item.className = "domain-card";
      const title = document.createElement("strong");
      title.textContent = `${line.postedOn} · ${line.walletName}`;
      const amount = line.amountMinor > 0
        ? `+${money(line.amountMinor, line.currency)}`
        : `−${money(Math.abs(line.amountMinor), line.currency)}`;
      const detail = document.createElement("p");
      detail.className = "muted";
      detail.textContent = `${line.description} · ${amount} · ${line.status}${line.duplicateOfLineId ? ` of line ${line.duplicateOfLineId}` : ""}`;
      item.append(title, detail);
      if (state.user.role !== "auditor") {
        const actions = document.createElement("div");
        actions.className = "form-actions";
        if (line.status === "unmatched") {
          actions.append(
            makeButton("Find ledger match", "find-bank-match", line.id),
            makeButton("Mark as transfer", "mark-bank-transfer", line.id)
          );
        }
        const remove = makeButton("Delete line", "delete-bank-line", line.id);
        remove.setAttribute("aria-label", `Delete ${line.postedOn} ${line.description} reconciliation line`);
        actions.append(remove);
        item.append(actions);
      }
      bankLineList.append(item);
    }
    if (!state.bankLines.length) appendEmpty(bankLineList, "No statement lines match these filters.");

    const investmentList = $("#investment-list");
    investmentList.replaceChildren();
    const priceSelect = $("#investment-price-holding");
    const saleSelect = $("#investment-sale-holding");
    const previousPriceId = priceSelect.value;
    const previousSaleId = saleSelect.value;
    priceSelect.replaceChildren();
    saleSelect.replaceChildren();
    for (const investment of state.investments) {
      const item = document.createElement("article");
      item.className = "domain-card";
      const title = document.createElement("strong");
      title.textContent = `${investment.symbol} · ${investment.name}`;
      const units = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 }).format(investment.unitsMicros / 1_000_000);
      const detail = document.createElement("p");
      detail.className = "muted";
      detail.textContent = `${units} units · cost ${money(investment.costBasisMinor, investment.currency)} · market ${money(investment.marketValueMinor, investment.currency)} · unrealized ${money(investment.unrealizedGainMinor, investment.currency)} · realized ${money(investment.realizedGainMinor, investment.currency)}`;
      item.append(title, detail);
      investmentList.append(item);
      for (const select of [priceSelect, saleSelect]) {
        if (select === saleSelect && investment.unitsMicros === 0) continue;
        const option = document.createElement("option");
        option.value = investment.id;
        option.textContent = `${investment.symbol} (${investment.currency})`;
        select.append(option);
      }
    }
    if (!state.investments.length) appendEmpty(investmentList, "No investments have been recorded.");
    if ([...priceSelect.options].some((option) => option.value === previousPriceId)) priceSelect.value = previousPriceId;
    if ([...saleSelect.options].some((option) => option.value === previousSaleId)) saleSelect.value = previousSaleId;
    const selectedInvestment = state.investments.find((item) => item.id === priceSelect.value);
    if (selectedInvestment) {
      setAmountPrecision("#investment-price-update", selectedInvestment.currency);
      setAmountPrecision("#investment-sale-price", selectedInvestment.currency);
    }
    const taxMappingList = $("#tax-mapping-list");
    taxMappingList.replaceChildren();
    for (const mapping of state.taxMappings) {
      const item = document.createElement("div");
      item.className = "domain-row";
      const category = document.createElement("strong");
      category.textContent = mapping.category;
      const bucket = document.createElement("span");
      bucket.textContent = mapping.bucket.replaceAll("_", " ");
      item.append(category, bucket);
      taxMappingList.append(item);
    }
    if (!state.taxMappings.length) appendEmpty(taxMappingList, "No tax category mappings are defined.");
  }
  async function showDebtSchedule(debtId) {
    const debt = state.debts.find((item) => item.id === debtId);
    if (!debt) throw new Error("Debt was not found. Refresh and try again.");
    const result = await api(`/debts/${encodeURIComponent(debtId)}/schedule`);
    state.currentDebtScheduleId = debtId;
    const panel = $("#debt-schedule-panel");
    const container = $("#debt-schedule");
    container.replaceChildren();
    $("#debt-schedule-title").textContent = `${debt.name} · amortization schedule`;
    const table = document.createElement("table");
    const caption = document.createElement("caption");
    caption.className = "sr-only";
    caption.textContent = `${debt.name} principal and interest installments`;
    const head = document.createElement("thead");
    const headerRow = document.createElement("tr");
    for (const label of ["Installment", "Due date", "Payment", "Principal", "Interest", "Remaining", "Status"]) {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = label;
      headerRow.append(cell);
    }
    head.append(headerRow);
    const body = document.createElement("tbody");
    for (const installment of result.installments) {
      const row = document.createElement("tr");
      addTextCell(row, String(installment.installmentNumber));
      addTextCell(row, installment.dueDate);
      addTextCell(row, money(installment.paymentMinor, debt.currency), "align-right");
      addTextCell(row, money(installment.principalMinor, debt.currency), "align-right");
      addTextCell(row, money(installment.interestMinor, debt.currency), "align-right");
      addTextCell(row, money(installment.balanceAfterMinor, debt.currency), "align-right");
      addTextCell(row, installment.status);
      body.append(row);
    }
    table.append(caption, head, body);
    container.append(table);
    panel.hidden = false;
  }
  async function refreshTransactions() {
    const query = new URLSearchParams({ search: $("#search-transactions").value, kind: $("#kind-filter").value });
    const data = await api(`/transactions?${query}`);
    const list = $("#transaction-list");
    list.replaceChildren();
    if (data.transactions.length === 0) {
      const row = document.createElement("tr");
      const cell = addTextCell(row, "No transactions found.", "empty-cell");
      cell.colSpan = 6;
      list.append(row);
      return;
    }
    for (const transaction of data.transactions) {
      const row = document.createElement("tr");
      addTextCell(row, new Date(transaction.occurred_at).toLocaleDateString());
      addTextCell(row, transaction.description);
      const type = addTextCell(row, transaction.kind);
      type.replaceChildren(Object.assign(document.createElement("span"), { className: "kind-pill", textContent: transaction.kind }));
      const category = addTextCell(row, transaction.category || "—");
      if (transaction.category) {
        category.replaceChildren(Object.assign(document.createElement("span"), {
          className: "category-pill",
          textContent: transaction.category
        }));
      }
      const amountLabel = transaction.target_minor === null || transaction.target_minor === undefined
        ? money(transaction.amount_minor, transaction.currency)
        : `${money(transaction.amount_minor, transaction.currency)} → ${money(transaction.target_minor, transaction.to_currency)}`;
      addTextCell(row, amountLabel, "align-right");
      const actions = document.createElement("td");
      const deleteButton = makeButton("Delete", "delete-transaction", transaction.id, "button button-danger");
      deleteButton.setAttribute("aria-label", `Delete transaction: ${transaction.description}`);
      actions.append(deleteButton);
      row.append(actions);
      list.append(row);
    }
  }
  async function refreshAuditor() {
    const [ledger, audit, reconciliation] = await Promise.all([
      api("/ledger"), api("/audit?limit=100"), api("/reconciliation")
    ]);
    $("#reconciliation-status").textContent = reconciliation.balanced
      ? "All posted transactions are balanced."
      : `${reconciliation.imbalances.length} transaction(s) need review.`;
    const rows = $("#ledger-list");
    rows.replaceChildren();
    for (const entry of ledger.entries) {
      const row = document.createElement("tr");
      addTextCell(row, new Date(entry.occurred_at).toLocaleDateString());
      addTextCell(row, entry.description);
      addTextCell(row, entry.account_name);
      addTextCell(row, entry.debit_minor ? money(entry.debit_minor, entry.currency) : "—", "align-right");
      addTextCell(row, entry.credit_minor ? money(entry.credit_minor, entry.currency) : "—", "align-right");
      rows.append(row);
    }
    const events = $("#audit-list");
    events.replaceChildren();
    for (const event of audit.events) {
      const item = document.createElement("div");
      item.className = "audit-entry";
      const summary = document.createElement("span");
      summary.textContent = `${event.actor_username} · ${event.action} · ${event.entity}`;
      const date = document.createElement("span");
      date.textContent = new Date(event.occurred_at).toLocaleString();
      item.append(summary, date);
      events.append(item);
    }
  }
  async function refresh() {
    setError("");
    try {
      await loadCurrencyMetadata();
      if (state.user.role === "auditor") await refreshAuditor();
      else {
        await refreshWallets();
        await refreshTransactions();
        if (state.user.role === "owner") await refreshAuditor();
      }
      await refreshDomain();
      await refreshMonthClosures();
    } catch (error) {
      setError(error.message);
    }
  }
  $("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("#login-error");
    error.hidden = true;
    try {
      const result = await api("/auth/login", { method: "POST", body: JSON.stringify({
        username: $("#username").value, password: $("#password").value,
        rememberMe: $("#remember-me").checked
      }) });
      state.user = result.actor;
      showSession();
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    }
  });
  $("#show-register").addEventListener("click", () => {
    $("#login-form").hidden = true;
    $("#register-form").hidden = false;
  });
  $("#show-login").addEventListener("click", () => {
    $("#register-form").hidden = true;
    $("#login-form").hidden = false;
  });
  $("#register-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("#register-error");
    error.hidden = true;
    try {
      const result = await api("/auth/register", { method: "POST", body: JSON.stringify({
        name: $("#register-name").value,
        email: $("#register-email").value,
        password: $("#register-password").value,
        rememberMe: $("#register-remember-me").checked,
        primaryCurrency: $("#register-primary-currency").value,
        mainWalletName: $("#register-main-wallet-name").value
      }) });
      state.user = result.actor;
      event.target.reset();
      $("#register-remember-me").checked = true;
      $("#register-primary-currency").value = "USD";
      $("#register-main-wallet-name").value = "Main Wallet";
      showSession();
    } catch (failure) {
      error.textContent = failure.message;
      error.hidden = false;
    }
  });
  $("#wallet-list").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action='archive-wallet']");
    if (!button) return;
    if (!window.confirm("Remove this wallet? It must have a zero balance. Historical ledger entries will be retained.")) return;
    try {
      await api(`/wallets/${encodeURIComponent(button.dataset.id)}`, { method: "DELETE" });
      await refresh();
    } catch (error) {
      setError(error.message);
    }
  });
  $("#logout-button").addEventListener("click", async () => {
    try { await api("/auth/logout", { method: "POST" }); } catch (error) { setError(error.message); }
    state.user = null;
    dashboard.hidden = true;
    $("#session-actions").hidden = true;
    loginView.hidden = false;
  });
  $("#dismiss-onboarding").addEventListener("click", async () => {
    try {
      await api("/onboarding/complete", { method: "POST" });
      state.user.onboardingCompleted = true;
      $("#onboarding-panel").hidden = true;
    } catch (error) { setError(error.message); }
  });
  $("#transaction-kind").addEventListener("change", (event) => {
    const transfer = event.target.value === "transfer";
    const split = event.target.value === "split";
    const expense = event.target.value === "expense";
    const income = event.target.value === "income";
    $("#single-wallet-fields").hidden = transfer;
    $("#transfer-fields").hidden = !transfer;
    $("#split-fields").hidden = !split;
    $("#expense-category-field").hidden = !expense && !income;
    $("#transaction-category-label").textContent = expense ? "Expense category" : "Income category (optional)";
    $("#transaction-category").required = expense;
    $("#amount-field").hidden = split;
    $("#wallet-select").required = !transfer;
    $("#amount").required = !split;
    $("#from-wallet").required = transfer;
    $("#to-wallet").required = transfer;
    for (const selector of ["#split-category-one", "#split-amount-one", "#split-category-two", "#split-amount-two"]) {
      $(selector).required = split;
    }
    const walletId = transfer ? Number($("#from-wallet").value) : Number($("#wallet-select").value);
    const walletCurrency = state.wallets.find((wallet) => wallet.id === walletId)?.currency;
    for (const selector of ["#amount", "#split-amount-one", "#split-amount-two"]) setAmountPrecision(selector, walletCurrency);
  });
  $("#wallet-select").addEventListener("change", () => $("#transaction-kind").dispatchEvent(new Event("change")));
  $("#from-wallet").addEventListener("change", () => $("#transaction-kind").dispatchEvent(new Event("change")));
  $("#transaction-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const kind = $("#transaction-kind").value;
      const data = {
        description: $("#description").value,
        occurredAt: new Date($("#occurred-at").value).toISOString()
      };
      if (kind === "transfer") {
        data.fromWalletId = Number($("#from-wallet").value);
        data.toWalletId = Number($("#to-wallet").value);
        const currency = state.wallets.find((wallet) => wallet.id === data.fromWalletId)?.currency;
        if (!currency) throw new Error("Select a valid source wallet.");
        data.amountMinor = toMinorUnits($("#amount").value, currency);
      } else {
        data.walletId = Number($("#wallet-select").value);
        const currency = state.wallets.find((wallet) => wallet.id === data.walletId)?.currency;
        if (!currency) throw new Error("Select a valid wallet.");
        if (kind === "split") {
          data.splits = [
            { category: $("#split-category-one").value, amountMinor: toMinorUnits($("#split-amount-one").value, currency) },
            { category: $("#split-category-two").value, amountMinor: toMinorUnits($("#split-amount-two").value, currency) }
          ];
        } else {
          data.amountMinor = toMinorUnits($("#amount").value, currency);
          const category = $("#transaction-category").value.trim();
          if (category && (kind === "expense" || kind === "income")) data.category = category;
        }
      }
      await api(`/transactions/${kind}`, { method: "POST", body: JSON.stringify(data) });
      event.target.reset();
      $("#transaction-kind").dispatchEvent(new Event("change"));
      $("#occurred-at").value = new Date().toISOString().slice(0, 16);
      await refresh();
    } catch (error) { setError(error.message); }
  });
  $("#conversion-source").addEventListener("change", () => {
    refreshConversionTargets();
    const source = state.wallets.find((wallet) => wallet.id === Number($("#conversion-source").value));
    if (source) setAmountPrecision("#conversion-amount", source.currency);
    loadLiveConversionRate();
  });
  $("#conversion-target").addEventListener("change", () => loadLiveConversionRate());
  $("#conversion-amount").addEventListener("input", updateConversionPreview);
  $("#conversion-rate").addEventListener("input", () => {
    if (liveRateRequestId) rateEditedDuringRequest = true;
    updateConversionPreview();
  });
  $("#conversion-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const sourceWalletId = Number($("#conversion-source").value);
    const sourceWallet = state.wallets.find((wallet) => wallet.id === sourceWalletId);
    const targetCurrency = $("#conversion-target").value;
    if (!sourceWallet || !targetCurrency || sourceWallet.currency === targetCurrency) {
      setError("Select different source and destination currencies.");
      return;
    }
    try {
      const result = await api("/transactions/convert", { method: "POST", body: JSON.stringify({
        sourceWalletId,
        targetCurrency,
        rate: $("#conversion-rate").value,
        amountMinor: toMinorUnits($("#conversion-amount").value, sourceWallet.currency),
        occurredAt: new Date($("#conversion-date").value).toISOString(),
        description: $("#conversion-description").value
      }) });
      $("#conversion-result").textContent = `Converted to ${money(result.targetMinor, targetCurrency)} (${targetCurrency}) using rate ${result.rateScaled / 100000000} effective ${result.rateDate} (half-up rounding).`;
      event.target.reset();
      $("#conversion-date").value = new Date().toISOString().slice(0, 16);
      await refresh();
      loadLiveConversionRate();
    } catch (error) { setError(error.message); }
  });
  $("#rate-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("/exchange-rates", { method: "POST", body: JSON.stringify({
        fromCurrency: $("#rate-from").value.toUpperCase(),
        toCurrency: $("#rate-to").value.toUpperCase(),
        rate: $("#rate-value").value,
        effectiveDate: $("#rate-date").value
      }) });
      event.target.reset();
      $("#rate-from").value = "USD";
      $("#rate-to").value = "EUR";
      await refreshDomain();
    } catch (error) { setError(error.message); }
  });
  $("#recurring-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const editId = event.target.dataset.editId;
      const walletId = Number($("#recurring-wallet").value);
      const wallet = state.wallets.find((entry) => entry.id === walletId);
      if (!wallet) throw new Error("Select a valid recurring wallet.");
      const data = {
        name: $("#recurring-name").value,
        kind: $("#recurring-kind").value,
        walletId,
        amountMinor: toMinorUnits($("#recurring-amount").value, wallet.currency),
        description: $("#recurring-description").value,
        frequency: $("#recurring-frequency").value,
        startDate: $("#recurring-start").value,
        endDate: $("#recurring-end").value || null
      };
      await api(editId ? `/recurring/${editId}` : "/recurring", { method: editId ? "PATCH" : "POST", body: JSON.stringify(data) });
      event.target.reset();
      delete event.target.dataset.editId;
      $("#recurring-form-title").textContent = "New recurring rule";
      $("#recurring-cancel-edit").hidden = true;
      $("#recurring-wallet").dispatchEvent(new Event("change"));
      await refreshDomain();
    } catch (error) { setError(error.message); }
  });
  $("#recurring-cancel-edit").addEventListener("click", () => {
    $("#recurring-form").reset();
    delete $("#recurring-form").dataset.editId;
    $("#recurring-form-title").textContent = "New recurring rule";
    $("#recurring-cancel-edit").hidden = true;
    $("#recurring-wallet").dispatchEvent(new Event("change"));
  });
  $("#run-recurring-button").addEventListener("click", async () => {
    try {
      const result = await api("/recurring/run", { method: "POST", body: JSON.stringify({ throughDate: new Date().toISOString().slice(0, 10), limit: 100 }) });
      setError("");
      $("#recurring-preview").textContent = `Posted ${result.posted}; already posted ${result.skipped}; remaining due ${result.remainingDue}.`;
      await refresh();
    } catch (error) { setError(error.message); }
  });
  $("#recurring-search").addEventListener("input", () => refreshDomain().catch((error) => setError(error.message)));
  $("#recurring-list").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const rule = state.recurring.find((item) => item.id === button.dataset.id);
    if (!rule) return;
    try {
      if (button.dataset.action === "preview-rule") {
        const through = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
        const result = await api(`/recurring/${rule.id}/preview?through=${through}&limit=6`);
        $("#recurring-preview").textContent = result.dates.length ? `${rule.name}: ${result.dates.join(", ")}` : `${rule.name}: no scheduled occurrences in this period.`;
      } else if (button.dataset.action === "edit-rule") {
        const form = $("#recurring-form");
        form.dataset.editId = rule.id;
        $("#recurring-form-title").textContent = "Edit recurring rule";
        $("#recurring-name").value = rule.name;
        $("#recurring-kind").value = rule.kind;
        $("#recurring-wallet").value = rule.walletId;
        const currency = state.wallets.find((wallet) => wallet.id === rule.walletId)?.currency;
        if (!currency) throw new Error("The recurring wallet is unavailable.");
        setAmountPrecision("#recurring-amount", currency);
        $("#recurring-amount").value = fromMinorUnits(rule.amountMinor, currency);
        $("#recurring-description").value = rule.description;
        $("#recurring-frequency").value = rule.frequency;
        $("#recurring-start").value = rule.startDate;
        $("#recurring-end").value = rule.endDate || "";
        $("#recurring-cancel-edit").hidden = false;
        $("#recurring-name").focus();
      } else {
        await api(`/recurring/${rule.id}/${button.dataset.action === "pause-rule" ? "pause" : "resume"}`, { method: "POST" });
        await refreshDomain();
      }
    } catch (error) { setError(error.message); }
  });
  $("#envelope-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const editId = event.target.dataset.editId;
      const data = {
        name: $("#envelope-name").value,
        category: $("#envelope-category").value,
        periodMonth: $("#envelope-period").value,
        currency: $("#envelope-currency").value,
        limitMinor: toMinorUnits($("#envelope-limit").value, $("#envelope-currency").value)
      };
      await api(editId ? `/budget-envelopes/${editId}` : "/budget-envelopes", { method: editId ? "PATCH" : "POST", body: JSON.stringify(data) });
      event.target.reset();
      delete event.target.dataset.editId;
      $("#envelope-form-title").textContent = "New budget envelope";
      $("#envelope-cancel-edit").hidden = true;
      $("#envelope-currency").dispatchEvent(new Event("change"));
      await refreshDomain();
    } catch (error) { setError(error.message); }
  });
  $("#envelope-cancel-edit").addEventListener("click", () => {
    $("#envelope-form").reset();
    delete $("#envelope-form").dataset.editId;
    $("#envelope-form-title").textContent = "New budget envelope";
    $("#envelope-cancel-edit").hidden = true;
    $("#envelope-currency").dispatchEvent(new Event("change"));
  });
  $("#envelope-list").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-action='edit-envelope']");
    if (!button) return;
    const envelope = state.envelopes.find((item) => item.id === button.dataset.id);
    if (!envelope) return;
    const form = $("#envelope-form");
    form.dataset.editId = envelope.id;
    $("#envelope-form-title").textContent = "Edit budget envelope";
    $("#envelope-name").value = envelope.name;
    $("#envelope-category").value = envelope.category;
    $("#envelope-period").value = envelope.period_month;
    $("#envelope-currency").value = envelope.currency;
    setAmountPrecision("#envelope-limit", envelope.currency);
    $("#envelope-limit").value = fromMinorUnits(envelope.limit_minor, envelope.currency);
    $("#envelope-cancel-edit").hidden = false;
    $("#envelope-name").focus();
  });
  $("#envelope-search").addEventListener("input", () => refreshDomain().catch((error) => setError(error.message)));
  $("#envelope-period-filter").addEventListener("change", () => refreshDomain().catch((error) => setError(error.message)));
  $("#goal-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("/goals", { method: "POST", body: JSON.stringify({
        name: $("#goal-name").value,
        targetMinor: toMinorUnits($("#goal-target").value, $("#goal-currency").value),
        currency: $("#goal-currency").value,
        targetDate: $("#goal-date").value || null
      }) });
      event.target.reset();
      $("#goal-currency").dispatchEvent(new Event("change"));
      await refreshDomain();
    } catch (error) { setError(error.message); }
  });
  $("#goal-movement-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const walletId = Number($("#goal-wallet").value);
      const wallet = state.wallets.find((entry) => entry.id === walletId);
      if (!wallet) throw new Error("Select a valid savings wallet.");
      await api(`/goals/${$("#goal-select").value}/${$("#goal-movement-kind").value}`, { method: "POST", body: JSON.stringify({
        walletId,
        amountMinor: toMinorUnits($("#goal-movement-amount").value, wallet.currency)
      }) });
      event.target.reset();
      $("#goal-wallet").dispatchEvent(new Event("change"));
      await refresh();
    } catch (error) { setError(error.message); }
  });
  $("#debt-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const walletId = Number($("#debt-wallet").value);
      const wallet = state.wallets.find((entry) => entry.id === walletId);
      if (!wallet) throw new Error("Select a valid debt proceeds wallet.");
      await api("/debts", { method: "POST", body: JSON.stringify({
        name: $("#debt-name").value,
        principalMinor: toMinorUnits($("#debt-principal").value, wallet.currency),
        annualRateBps: Math.round(Number($("#debt-rate").value) * 100),
        termMonths: Number($("#debt-term").value),
        walletId,
        startDate: $("#debt-start-date").value
      }) });
      event.target.reset();
      $("#debt-start-date").value = new Date().toISOString().slice(0, 10);
      $("#debt-wallet").dispatchEvent(new Event("change"));
      await refresh();
    } catch (error) { setError(error.message); }
  });
  $("#debt-list").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    try {
      if (button.dataset.action === "view-debt-schedule") {
        await showDebtSchedule(button.dataset.id);
      } else if (button.dataset.action === "pay-debt-installment") {
        const schedule = await api(`/debts/${encodeURIComponent(button.dataset.id)}/schedule`);
        const next = schedule.installments.find((installment) => installment.status === "scheduled");
        if (!next) throw new Error("This debt has no remaining scheduled installments.");
        await api(`/debts/${encodeURIComponent(button.dataset.id)}/installments/${next.installmentNumber}/pay`, {
          method: "POST", body: JSON.stringify({})
        });
        await refresh();
        await showDebtSchedule(button.dataset.id);
      }
    } catch (error) { setError(error.message); }
  });
  $("#debt-search").addEventListener("input", () => refreshDomain().catch((error) => setError(error.message)));
  $("#investment-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const walletId = Number($("#investment-wallet").value);
      const wallet = state.wallets.find((item) => item.id === walletId);
      if (!wallet) throw new Error("Select a valid funding wallet.");
      const unitsMicros = Math.round(Number($("#investment-units").value) * 1_000_000);
      await api("/investments", { method: "POST", body: JSON.stringify({
        name: $("#investment-name").value,
        symbol: $("#investment-symbol").value,
        walletId,
        unitsMicros,
        unitPriceMinor: toMinorUnits($("#investment-price").value, wallet.currency),
        occurredAt: new Date($("#investment-date").value).toISOString()
      }) });
      event.target.reset();
      $("#investment-date").value = new Date().toISOString().slice(0, 16);
      await refresh();
    } catch (error) { setError(error.message); }
  });
  $("#investment-price-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const investment = state.investments.find((item) => item.id === $("#investment-price-holding").value);
      if (!investment) throw new Error("Select a valid investment holding.");
      $("#investment-price-status").textContent = "";
      const result = await api(`/investments/${encodeURIComponent(investment.id)}/prices`, {
        method: "POST",
        body: JSON.stringify({
          priceMinor: toMinorUnits($("#investment-price-update").value, investment.currency),
          effectiveDate: $("#investment-price-date").value
        })
      });
      setError("");
      $("#investment-price-status").textContent = `Saved unit price snapshot effective ${result.effectiveDate}.`;
      await refreshDomain();
    } catch (error) { setError(error.message); }
  });
  $("#investment-price-date").addEventListener("change", () => {
    $("#investment-price-status").textContent = "";
  });
  $("#investment-sale-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const investment = state.investments.find((item) => item.id === $("#investment-sale-holding").value);
      if (!investment) throw new Error("Select an available investment holding.");
      await api(`/investments/${encodeURIComponent(investment.id)}/sales`, {
        method: "POST",
        body: JSON.stringify({
          unitsMicros: Math.round(Number($("#investment-sale-units").value) * 1_000_000),
          unitPriceMinor: toMinorUnits($("#investment-sale-price").value, investment.currency),
          occurredAt: new Date($("#investment-sale-date").value).toISOString()
        })
      });
      event.target.reset();
      $("#investment-sale-date").value = new Date().toISOString().slice(0, 16);
      await refresh();
    } catch (error) { setError(error.message); }
  });
  $("#investment-wallet").addEventListener("change", () => {
    const wallet = state.wallets.find((item) => item.id === Number($("#investment-wallet").value));
    if (wallet) setAmountPrecision("#investment-price", wallet.currency);
  });
  for (const selector of ["#investment-price-holding", "#investment-sale-holding"]) {
    $(selector).addEventListener("change", () => {
      const investment = state.investments.find((item) => item.id === $(selector).value);
      if (investment) {
        setAmountPrecision("#investment-price-update", investment.currency);
        setAmountPrecision("#investment-sale-price", investment.currency);
      }
    });
  }
  $("#tax-map-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("/tax-categories", { method: "PUT", body: JSON.stringify({
        category: $("#tax-category").value,
        bucket: $("#tax-bucket").value
      }) });
      event.target.reset();
      await refreshDomain();
    } catch (error) { setError(error.message); }
  });
  $("#tax-summary-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await loadTaxSummary();
      setError("");
    } catch (error) { setError(error.message); }
  });

  $("#bank-import-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const result = await api("/bank-reconciliation/imports", { method: "POST", body: JSON.stringify({
        walletId: Number($("#bank-wallet").value),
        csv: $("#bank-csv").value
      }) });
      $("#bank-import-result").textContent = `Imported ${result.importedRows} new row(s); flagged ${result.duplicateRows} duplicate(s).`;
      event.target.reset();
      await refreshDomain();
    } catch (error) { setError(error.message); }
  });
  $("#bank-csv-file").addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    if (file.size > 1_000_000) {
      setError("CSV input must be 1 MB or smaller.");
      event.target.value = "";
      return;
    }
    try {
      $("#bank-csv").value = await file.text();
      setError("");
    } catch (error) { setError(`Could not read the selected CSV: ${error.message}`); }
  });
  $("#bank-import-list").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action='delete-bank-import']");
    if (!button) return;
    const imported = state.bankImports.find((item) => item.id === button.dataset.id);
    if (!imported) return;
    if (!confirm(`Delete this import and its ${imported.totalRows} reconciliation line(s)? Existing ledger transactions will not be changed.`)) return;
    try {
      await api(`/bank-reconciliation/imports/${encodeURIComponent(imported.id)}`, { method: "DELETE" });
      await refreshDomain();
    } catch (error) { setError(error.message); }
  });
  $("#bank-line-list").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const lineId = Number(button.dataset.id || button.dataset.lineId);
    try {
      if (button.dataset.action === "delete-bank-line") {
        const line = state.bankLines.find((item) => item.id === lineId);
        if (!line) return;
        if (!confirm(`Delete this ${line.status} reconciliation line? The matched ledger transaction, if any, will not be changed.`)) return;
        await api(`/bank-reconciliation/lines/${lineId}`, { method: "DELETE" });
        await refreshDomain();
      } else if (button.dataset.action === "mark-bank-transfer") {
        await api(`/bank-reconciliation/lines/${lineId}/transfer`, { method: "POST", body: JSON.stringify({}) });
        await refreshDomain();
      } else if (button.dataset.action === "find-bank-match") {
        const result = await api(`/bank-reconciliation/lines/${lineId}/matches?timeZone=${encodeURIComponent(localTimeZone)}`);
        const item = button.closest(".domain-card");
        const matches = document.createElement("div");
        matches.className = "form-actions bank-matches";
        if (!result.matches.length) {
          const message = document.createElement("span");
          message.className = "muted";
          message.textContent = "No exact ledger matches found.";
          matches.append(message);
        } else if (result.matches.length === 1) {
          await api(`/bank-reconciliation/lines/${lineId}/match`, {
            method: "POST", body: JSON.stringify({ entryId: result.matches[0].entryId, timeZone: localTimeZone })
          });
          await refreshDomain();
          return;
        } else {
          const select = document.createElement("select");
          select.setAttribute("aria-label", "Select an exact ledger entry to reconcile");
          for (const match of result.matches) {
            const option = document.createElement("option");
            option.value = match.entryId;
            option.textContent = `${new Date(match.occurredAt).toLocaleString()} · ${match.description} · entry ${match.entryId}`;
            select.append(option);
          }
          const confirm = makeButton("Confirm match", "confirm-bank-match", "");
          confirm.dataset.lineId = String(lineId);
          matches.append(select, confirm);
        }
        item.querySelector(".bank-matches")?.remove();
        item.append(matches);
      } else if (button.dataset.action === "confirm-bank-match") {
        const item = button.closest(".domain-card");
        const entryId = Number(item.querySelector(".bank-matches select").value);
        await api(`/bank-reconciliation/lines/${lineId}/match`, {
          method: "POST", body: JSON.stringify({ entryId, timeZone: localTimeZone })
        });
        await refreshDomain();
      }
    } catch (error) { setError(error.message); }
  });
  $("#bank-line-search").addEventListener("input", () => refreshDomain().catch((error) => setError(error.message)));
  $("#bank-line-status").addEventListener("change", () => refreshDomain().catch((error) => setError(error.message)));
  $("#statement-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await loadMonthlyStatements();
      setError("");
    } catch (error) { setError(error.message); }
  });
  $("#statement-month").addEventListener("change", () => refreshMonthClosures().catch((error) => setError(error.message)));
  $("#close-month-button").addEventListener("click", async () => {
    const yearMonth = $("#statement-month").value;
    if (!yearMonth) {
      setError("Choose a month to close.");
      return;
    }
    try {
      await api(`/months/${encodeURIComponent(yearMonth)}/close`, { method: "POST", body: JSON.stringify({}) });
      setError("");
      await refreshMonthClosures();
      await loadMonthlyStatements();
    } catch (error) { setError(error.message); }
  });
  $("#reopen-month-button").addEventListener("click", async () => {
    const yearMonth = $("#statement-month").value;
    const reason = $("#reopen-reason").value.trim();
    if (!yearMonth) {
      setError("Choose a month to reopen.");
      return;
    }
    if (!$("#reopen-reason").reportValidity()) return;
    try {
      await api(`/months/${encodeURIComponent(yearMonth)}/reopen`, {
        method: "POST", body: JSON.stringify({ reason })
      });
      $("#reopen-reason").value = "";
      setError("");
      await refreshMonthClosures();
      await loadMonthlyStatements();
    } catch (error) { setError(error.message); }
  });

  async function loadCashFlowForecast() {
    const query = new URLSearchParams({
      horizonDays: $("#forecast-horizon").value,
      recurringIncomeBps: String(Math.round(Number($("#forecast-income").value) * 100)),
      recurringExpenseBps: String(Math.round(Number($("#forecast-expense").value) * 100)),
      debtPaymentsBps: String(Math.round(Number($("#forecast-debt").value) * 100)),
      budgetSpendBps: String(Math.round(Number($("#forecast-budget").value) * 100)),
      goalFundingBps: String(Math.round(Number($("#forecast-goals").value) * 100))
    });
    const result = await api(`/forecasts/cash-flow?${query}`);
    const container = $("#forecast-results");
    container.replaceChildren();
    for (const projection of result.currencies) {
      const card = document.createElement("article");
      card.className = "domain-card";
      const title = document.createElement("strong");
      title.textContent = `${projection.currency} cash projection`;
      const summary = document.createElement("p");
      summary.className = "muted";
      summary.textContent = `${result.startDate} through ${result.endDate} · opening ${money(projection.openingBalanceMinor, projection.currency)} · inflows ${money(projection.totalInflowsMinor, projection.currency)} · outflows ${money(projection.totalOutflowsMinor, projection.currency)} · projected ${money(projection.endingBalanceMinor, projection.currency)}`;
      const details = document.createElement("details");
      const heading = document.createElement("summary");
      heading.textContent = "Daily projection";
      const tableWrap = document.createElement("div");
      tableWrap.className = "table-wrap";
      const table = document.createElement("table");
      const caption = document.createElement("caption");
      caption.className = "sr-only";
      caption.textContent = `${projection.currency} daily projected cash balances`;
      const thead = document.createElement("thead");
      const header = document.createElement("tr");
      for (const label of ["Date", "Inflow", "Outflow", "Projected balance"]) {
        const cell = document.createElement("th");
        cell.scope = "col";
        cell.textContent = label;
        header.append(cell);
      }
      thead.append(header);
      const tbody = document.createElement("tbody");
      for (const day of projection.days) {
        const row = document.createElement("tr");
        addTextCell(row, day.date);
        addTextCell(row, money(day.inflowMinor, projection.currency), "align-right");
        addTextCell(row, money(day.outflowMinor, projection.currency), "align-right");
        const balanceCell = addTextCell(row, money(day.closingBalanceMinor, projection.currency), "align-right");
        balanceCell.setAttribute("aria-label", `${projection.currency} projected ending balance`);
        tbody.append(row);
      }
      table.append(caption, thead, tbody);
      tableWrap.append(table);
      details.append(heading, tableWrap);
      card.append(title, summary, details);
      container.append(card);
    }
    if (!result.currencies.length) appendEmpty(container, "No wallets are available to forecast.");
  }
  $("#forecast-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await loadCashFlowForecast();
      setError("");
    } catch (error) { setError(error.message); }
  });

  $("#goal-select").addEventListener("change", refreshGoalWallets);
  $("#recurring-wallet").addEventListener("change", () => {
    const wallet = state.wallets.find((entry) => entry.id === Number($("#recurring-wallet").value));
    if (wallet) setAmountPrecision("#recurring-amount", wallet.currency);
  });
  $("#goal-wallet").addEventListener("change", () => {
    const wallet = state.wallets.find((entry) => entry.id === Number($("#goal-wallet").value));
    if (wallet) setAmountPrecision("#goal-movement-amount", wallet.currency);
  });
  $("#debt-wallet").addEventListener("change", () => {
    const wallet = state.wallets.find((entry) => entry.id === Number($("#debt-wallet").value));
    if (wallet) setAmountPrecision("#debt-principal", wallet.currency);
  });
  $("#goal-currency").addEventListener("change", () => {
    try { setAmountPrecision("#goal-target", $("#goal-currency").value); } catch (error) { setError(error.message); }
  });
  $("#envelope-currency").addEventListener("change", () => {
    try { setAmountPrecision("#envelope-limit", $("#envelope-currency").value); } catch (error) { setError(error.message); }
  });
  $("#wallet-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("/wallets", { method: "POST", body: JSON.stringify({
        name: $("#wallet-name").value, currency: $("#wallet-currency").value
      }) });
      event.target.reset();
      $("#wallet-currency").value = state.workspace.baseCurrency;
      await refreshWallets();
    } catch (error) { setError(error.message); }
  });
  $("#primary-wallet-select").addEventListener("change", () => {
    const wallet = state.wallets.find((entry) => entry.id === Number($("#primary-wallet-select").value));
    if (wallet) $("#primary-wallet-name").value = wallet.name;
  });
  $("#workspace-settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api("/workspace/settings", { method: "PATCH", body: JSON.stringify({
        baseCurrency: $("#workspace-base-currency").value,
        primaryWalletId: Number($("#primary-wallet-select").value),
        primaryWalletName: $("#primary-wallet-name").value
      }) });
      await refreshWallets(true);
      $("#wallet-select").dispatchEvent(new Event("change"));
      setError("");
    } catch (error) { setError(error.message); }
  });
  $("#search-transactions").addEventListener("input", () => refreshTransactions().catch((error) => setError(error.message)));
  $("#kind-filter").addEventListener("change", () => refreshTransactions().catch((error) => setError(error.message)));
  $("#transaction-list").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action='delete-transaction']");
    if (!button) return;
    if (!window.confirm("Delete this transaction and reverse its ledger entries?")) return;
    let response;
    try {
      response = await fetch(`/api/transactions/${encodeURIComponent(button.dataset.id)}`, {
        method: "DELETE",
        headers: state.token ? { Authorization: `Bearer ${state.token}` } : {}
      });
    } catch (error) {
      window.alert(`Could not delete transaction: ${error.message}`);
      return;
    }
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const message = typeof payload?.error === "string"
        ? payload.error
        : payload?.error?.message || `Request failed (${response.status})`;
      window.alert(`Could not delete transaction: ${message}`);
      return;
    }
    try {
      await refresh();
      if (state.user.role === "owner") await refreshAuditor();
      if (state.currentDebtScheduleId) {
        if (state.debts.some((debt) => debt.id === state.currentDebtScheduleId)) {
          await showDebtSchedule(state.currentDebtScheduleId);
        } else {
          state.currentDebtScheduleId = null;
          $("#debt-schedule-panel").hidden = true;
          $("#debt-schedule").replaceChildren();
        }
      }
      if ($("#statement-output").childElementCount) await loadMonthlyStatements();
      if ($("#tax-summary").childElementCount) await loadTaxSummary();
      if ($("#forecast-results").childElementCount) await loadCashFlowForecast();
      setError("");
    } catch (error) { setError(error.message); }
  });
  $("#reconcile-button").addEventListener("click", () => refreshAuditor().catch((error) => setError(error.message)));
  $("#backup-button").addEventListener("click", async () => {
    try {
      const snapshot = await api("/backup");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" }));
      link.download = `finance-backup-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (error) { setError(error.message); }
  });
  $("#restore-file").addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file || !confirm("Restore this backup? Current ledger and wallet data will be replaced.")) return;
    try {
      await api("/restore", { method: "POST", body: await file.text() });
      setError("");
      await refresh();
      alert("Backup restored.");
    } catch (error) { setError(error.message); }
    event.target.value = "";
  });
  $("#occurred-at").value = new Date().toISOString().slice(0, 16);
  $("#statement-month").value = new Date().toISOString().slice(0, 7);
  $("#conversion-date").value = new Date().toISOString().slice(0, 16);
  $("#investment-date").value = new Date().toISOString().slice(0, 16);
  $("#investment-price-date").value = localDateInputValue();
  $("#investment-sale-date").value = new Date().toISOString().slice(0, 16);
  $("#tax-summary-month").value = new Date().toISOString().slice(0, 7);
  $("#recurring-start").value = new Date().toISOString().slice(0, 10);
  $("#debt-start-date").value = new Date().toISOString().slice(0, 10);
  $("#envelope-period").value = new Date().toISOString().slice(0, 7);
  $("#rate-date").value = new Date().toISOString().slice(0, 10);
  loadCurrencyMetadata().catch((error) => {
    $("#register-error").textContent = `Currency options could not be loaded: ${error.message}`;
    $("#register-error").hidden = false;
  });
  api("/me").then((result) => {
    state.user = {
      id: result.user.id, username: result.user.email, name: result.user.name, role: result.user.role,
      workspaceId: result.user.workspace_id, onboardingCompleted: Boolean(result.user.onboarding_completed)
    };
    showSession();
  }).catch(() => {});
})();
