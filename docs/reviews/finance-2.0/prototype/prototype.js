"use strict";

const main = document.querySelector("#content");
const rail = document.querySelector("#navigation");
const menu = document.querySelector("#menu");
const dialog = document.querySelector("#action-dialog");
const money = (value) => new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", maximumFractionDigits: 0 }).format(value);
const icons = {
  overview: 'M3 12h7V3H3z M14 21h7V12h-7z M14 3h7v5h-7z M3 16h7v5H3z',
  fees: 'M5 3h14v18H5z M8 7h8 M8 11h8 M8 15h4',
  invoices: 'M5 3h10l4 4v14H5z M14 3v5h5 M8 12h8 M8 16h8',
  debtors: 'M3 20h18 M6 16v-4 M12 16V8 M18 16V4',
  verification: 'M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11z M8 11l3 3 5-5',
  more: 'M4 12h16 M4 6h16 M4 18h16',
};
const icon = (name) => `<svg class="icon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
const destinations = [["overview", "Overview"], ["fees", "Fees"], ["invoices", "Invoices"], ["debtors", "Debtors"], ["verification", "Payment verification"]];
const groups = [["Collections", ["Payment reminders"]], ["Billing", ["Extra charges", "Discounts"]], ["Expenditure", ["Expenses", "Payroll"]], ["Configuration", ["Payment settings"]]];
const invoices = [
  { id: "INV-2026-0142", name: "Chidinma Adeleke", admission: "VF-0241", className: "JSS 2A", term: "Second term", due: "18 Feb 2026", billed: 125000, paid: 75000, balance: 50000, status: "Part paid", pending: true },
  { id: "INV-2026-0143", name: "Somto Nwosu", admission: "VF-0138", className: "Primary 5", term: "Second term", due: "18 Feb 2026", billed: 98000, paid: 0, balance: 98000, status: "Unpaid", pending: false },
  { id: "INV-2026-0144", name: "Zara Okafor", admission: "VF-0217", className: "JSS 1B", term: "Second term", due: "18 Feb 2026", billed: 112000, paid: 112000, balance: 0, status: "Paid", pending: false },
  { id: "INV-2026-0117", name: "Tobi Adeyemi", admission: "VF-0084", className: "Primary 4", term: "First term", due: "16 Jan 2026", billed: 95000, paid: 25000, balance: 70000, status: "Part paid", pending: false },
  { id: "INV-2026-0149", name: "Kemi Bello", admission: "VF-0223", className: "JSS 2A", term: "Second term", due: "18 Feb 2026", billed: 125000, paid: 105000, balance: 20000, status: "Part paid", pending: true },
];
const learners = [...invoices, { name: "Zainab Musa", admission: "VF-0283", className: "JSS 1B", balance: 0 }];
const claims = [
  { id: "VF-T0142", invoice: invoices[0], amount: 50000, payer: "B. Adeleke", sent: "18 Feb 2026 · 10:14 WAT", bank: "0025418842", status: "Pending" },
  { id: "VF-T0149", invoice: invoices[4], amount: 20000, payer: "A. Bello", sent: "18 Feb 2026 · 09:21 WAT", bank: "0025418844", status: "Pending" },
  { id: "VF-T0143", invoice: invoices[1], amount: 98000, payer: "S. Nwosu", sent: "17 Feb 2026 · 15:09 WAT", bank: "0025418837", status: "Pending", scan: "Scan pending" },
  { id: "VF-T0117", invoice: invoices[3], amount: 25000, payer: "T. Adeyemi", sent: "16 Jan 2026 · 08:45 WAT", bank: "0025418811", status: "Approved" },
  { id: "VF-T0144", invoice: invoices[2], amount: 112000, payer: "Z. Okafor", sent: "16 Feb 2026 · 08:42 WAT", bank: "0025418812", status: "Rejected" },
];
const pendingCount = () => claims.filter((claim) => claim.status === "Pending").length;
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const action = (label, style = "") => `<button type="button" class="button ${style}" data-action="${label}">${label}</button>`;
const link = (target, label, style = "") => `<a class="button ${style}" href="#${target}">${label}</a>`;
const status = (text) => `<span class="pill ${["Paid", "Approved"].includes(text) ? "good" : ["Pending", "Part paid", "Unpaid", "Overdue", "Scan pending"].includes(text) ? "warn" : ""}">${text}</span>`;
const head = (title, detail, actions = "") => `<header class="title"><div><h1>${title}</h1><p>${detail}</p></div><div class="actions">${actions}</div></header>`;
const section = (title, detail = "", right = "") => `<div class="section-head"><div><h2>${title}</h2>${detail ? `<p>${detail}</p>` : ""}</div>${right}</div>`;
const metric = (title, value, detail, marked = false) => `<div class="metric ${marked ? "marked" : ""}"><h3>${title}</h3><strong>${typeof value === "number" ? money(value) : value}</strong><small>${detail}</small></div>`;
const table = (headers, rows) => `<table role="table"><thead role="rowgroup"><tr role="row">${headers.map((header) => `<th role="columnheader" scope="col">${header}</th>`).join("")}</tr></thead><tbody role="rowgroup">${rows.map((row) => `<tr role="row">${row.map((value, index) => `<td role="cell" data-label="${headers[index]}">${value}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
const scope = () => `<label class="filter-scope">Academic year<select id="year" aria-label="Academic year"><option>2025 / 2026</option></select></label>
<label class="filter-scope">Term<select id="term" aria-label="Term"><option>Second term</option><option>First term</option></select></label>`;
const classFilter = () => `<label>Class<select id="class-filter"><option value="">All classes</option>${[...new Set(invoices.map((row) => row.className))].map((name) => `<option>${name}</option>`).join("")}</select></label>`;
const matchingClass = (row) => !document.querySelector("#class-filter")?.value || row.className === document.querySelector("#class-filter").value;
const pagination = (name) => `<div class="pagination"><span id="${name}-page-label"></span><div class="actions"><button class="button" data-page="${name}" data-delta="-1" aria-label="Previous ${name} page">Previous</button><button class="button" data-page="${name}" data-delta="1" aria-label="Next ${name} page">Next</button></div></div>`;
const pages = { invoices: 0, debtors: 0, transfers: 0 };
function pageRows(name, rows, size = 3) {
  const max = Math.max(0, Math.ceil(rows.length / size) - 1);
  pages[name] = Math.min(max, Math.max(0, pages[name]));
  queueMicrotask(() => {
    const label = document.querySelector(`#${name}-page-label`);
    if (!label) return;
    label.textContent = rows.length ? `${pages[name] * size + 1}–${Math.min((pages[name] + 1) * size, rows.length)} of ${rows.length}` : "0 results";
    document.querySelector(`[data-page="${name}"][data-delta="-1"]`).disabled = pages[name] === 0;
    document.querySelector(`[data-page="${name}"][data-delta="1"]`).disabled = pages[name] === max;
  });
  return rows.slice(pages[name] * size, (pages[name] + 1) * size);
}
const period = () => document.querySelector("#term")?.value ?? "Second term";
const selectedInvoice = () => invoices.find((row) => row.id === location.hash.split("/")[1]) ?? invoices[0];
const selectedClaim = () => claims.find((row) => row.id === location.hash.split("/")[1]) ?? claims[0];
const attention = () => pendingCount() > 0 ? `<a class="attention" href="#verification"><span><strong>${pendingCount()} bank transfers awaiting review</strong><small>Submitted transfers are awaiting independent confirmation.</small></span><span aria-hidden="true">→</span></a>` : "";
const nameCell = (row) => `<strong>${row.name}</strong><small>${row.admission} · ${row.className}</small>`;

function studentResults(query = "") {
  return learners.filter((row) => `${row.name} ${row.admission}`.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 4).map((row) =>
    `<div class="result"><div>${nameCell(row)}</div>${row.id
      ? `<a class="text-link" href="#invoice/${row.id}">${row.balance ? money(row.balance) + " due" : "View paid invoice"}</a>`
      : '<small>No open invoice</small>'}</div>`).join("") || '<p class="muted">No students found. Try a name or admission number.</p>';
}

const summaries = {
  "Second term": { billed: 8420000, collected: 6385000, outstanding: 2035000, expenses: 1820000, unapplied: 45000, trajectory: [940000, 1685000, 2870000, 4235000, 5170000, 6385000] },
  "First term": { billed: 7100000, collected: 6100000, outstanding: 1000000, expenses: 1500000, unapplied: 0, trajectory: [720000, 2000000, 2900000, 3800000, 5100000, 6100000] },
};

function overview() {
  return `${head("Finance overview", "Monitor collections, balances and items that need your attention.",
    action("Reports and exports") + action("Record payment", "primary"))}
    <div class="filters">${scope()}</div>
    <div class="metrics overview-metrics" id="scope-metrics">${scopeMetrics(period())}</div>
    <div class="split overview-split">
      <div class="stack">
        <section class="panel trajectory-panel">${section("Revenue trajectory", "Cumulative posted collections · Selected term")}<div id="trajectory">${trajectory(period())}</div></section>
        <section class="panel">${section("Collections by class", "Allocated payments as a share of billed amounts", '<a class="text-link" href="#debtors">View debtors →</a>')}
          <div id="performance" class="performance">${performance(period())}</div>
        </section>
      </div>
      <div class="stack">
        <section class="panel attention-panel">${section("Needs attention")}${attention()}<div class="entry"><div><strong>Unapplied funds</strong><small>Received funds awaiting allocation · Selected term</small></div><strong id="unapplied">${money(summaries[period()].unapplied)}</strong></div></section>
        <section class="panel student-panel">${section("Find a student", "Open current invoices or earlier balances.")}
          <label>Student name or admission number<input id="student-search" type="search" placeholder="Search by name or admission no."></label>
          <div class="results" id="student-results">${studentResults()}</div>
        </section>
      </div>
    </div>`;
}

function scopeMetrics(term) {
  const data = summaries[term];
  return metric("Total billed", data.billed, "Issued invoices")
    + metric("Total collected", data.collected, "Posted collections", true)
    + metric("Outstanding", data.outstanding, "Unpaid invoice balances")
    + metric("Collection rate", (100 * data.collected / data.billed).toFixed(1) + "%", "Collected / billed")
    + metric("Expenses", data.expenses, "Recorded expenditure")
    + metric("Net position", data.collected - data.expenses, "Collections less expenses");
}

function trajectory(term) {
  const totals = summaries[term].trajectory;
  const points = totals.map((total, index) => [index * 100, 140 - total / 7000000 * 134]);
  const curve = points.map(([x, y]) => `${x},${y.toFixed(1)}`).join(" ");
  return `<div class="chart"><div class="chart-scale" aria-hidden="true"><span>₦7m</span><span>₦3.5m</span><span>₦0</span></div>
    <div><svg role="img" aria-label="Cumulative totals by week. ${totals.map(money).join(", ")}" viewBox="-3 -4 506 148" preserveAspectRatio="none">
    <path d="M0 6H500 M0 73H500 M0 140H500" class="gridlines"/>
    <polygon points="0,140 ${curve} 500,140" class="chart-fill"/>
    <polyline points="${curve}" class="chart-line"/>
    ${points.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="3"><title>${money(totals[x / 100])}</title></circle>`).join("")}</svg>
    <div class="chart-labels"><span>Week 1</span><span>Week 3</span><span>Week 6</span></div></div></div>`;
}

function performance(term) {
  return (term === "First term" ? [["Primary 4", 91], ["Primary 5", 85], ["JSS 2A", 79]]
    : [["Primary 4", 84], ["Primary 5", 72], ["JSS 2A", 68]])
    .map(([name, value]) => `<div><p><strong>${name}</strong><span>${value}% collected</span></p><div class="progress"><span style="width:${value}%"></span></div></div>`).join("");
}

function invoiceRows() {
  const q = document.querySelector("#ledger-search")?.value.trim().toLowerCase() ?? "";
  const filter = document.querySelector("#invoice-status")?.value ?? "";
  const rows = invoices.filter((row) => row.term === period() && matchingClass(row)
    && (!filter || filter === row.status)
    && `${row.name} ${row.admission} ${row.id}`.toLowerCase().includes(q));
  return rows.length ? table(["Student", "Invoice", "Status", "Billed", "Outstanding", "Due date"], pageRows("invoices", rows).map((row) => [
    `<a href="#invoice/${row.id}">${row.name}</a><small>${row.admission} · ${row.className}</small>`,
    `<a href="#invoice/${row.id}">${row.id}</a>`, status(row.status) + (row.term === "First term" && row.balance ? " " + status("Overdue") : "") + (claims.some((c) => c.invoice.id === row.id && c.status === "Pending") ? "<small>Transfer awaiting review</small>" : ""),
    money(row.billed), money(row.balance), row.due,
  ])) : '<p class="muted">No invoices match these filters.</p>';
}

function invoiceList() {
  return `${head("Invoices", "Issue bills and follow up on what families owe.", action("Export invoices") + action("Print register") + action("Generate invoices", "primary"))}
    <div class="filters">${scope()}${classFilter()}
      <label class="search-field">Student or invoice<input type="search" id="ledger-search" placeholder="Search name, admission or invoice"></label>
      <label>Status<select id="invoice-status" aria-label="Status"><option value="">All statuses</option><option>Paid</option><option>Part paid</option><option>Unpaid</option></select></label>
    </div><section class="panel">${section("Invoice register")}<div id="invoice-rows">${invoiceRows()}</div>${pagination("invoices")}</section>`;
}

function invoiceDetails() {
  const row = selectedInvoice();
  const claim = claims.find((item) => item.invoice.id === row.id && item.status === "Pending");
  const isExample = row.id === invoices[0].id;
  return `<a class="crumb" href="#invoices">← All invoices</a>
    ${head(row.id, `${row.name} · ${row.admission} · ${row.className} · ${row.term}`, action("Print invoice") + (row.balance ? action("Record payment", "primary") : ""))}
    <div class="metrics">${metric("Invoice total", row.billed, row.term)}${metric("Paid", row.paid, "Allocated payments")}${metric("Outstanding", row.balance, row.status, true)}</div>
    <div class="split"><div class="stack">
      <section class="panel">${section("Charges", row.due ? `Due ${row.due}` : "", status(row.status))}
        ${table(["Description", "Amount"], isExample ? [["Tuition", money(110000)], ["Learning materials", money(15000)]] : [["School fees", money(row.billed)]])}
      </section>
      <section class="panel">${section("Payments and receipts")}
        ${row.paid ? `<div class="entry"><div><strong>${money(row.paid)}</strong><small>Posted payment · Bank transfer</small></div>${action("View receipt")}</div>` : "<p class='muted'>No payments have been posted.</p>"}
        <details class="danger-zone"><summary>Restricted actions</summary><p class="muted">Available only with the existing refund or cancellation permission and after invoice eligibility checks.</p>${action("Review reconciliation")}</details>
      </section>
    </div><div class="stack">
      ${claim ? `<a class="attention" href="#verification/${claim.id}"><span><strong>${money(claim.amount)} awaiting verification</strong><small>Pending transfer · ${claim.id}</small></span><span aria-hidden="true">→</span></a>` : ""}
      <section class="panel">${section("Collection actions")}
        <div class="chip-list">${row.balance ? action("Send reminder") + action("Manage payment links") : ""}</div>
        <details ${isExample ? "open" : ""}><summary>Instalments and payment plans</summary>${isExample ? `<div class="entry"><span>1 · 4 February</span>${status("Paid")}</div><div class="entry"><span>2 · ${money(50000)} due 18 February</span>${action("Manage instalment link")}</div>` : ""}${action("Review payment plan")}</details>
        <details><summary>Invoice history</summary><p class="muted">Keep issue, cancellation and receipt records accessible here.</p></details>
      </section>
    </div></div>`;
}

function debtorRows() {
  const q = document.querySelector("#debtor-search")?.value.trim().toLowerCase() ?? "";
  const filtered = invoices.filter((item) => item.balance && matchingClass(item) && (document.querySelector("#debtor-scope")?.value !== "term" || item.term === period()) && `${item.name} ${item.admission}`.toLowerCase().includes(q));
  return filtered.length ? table(["Student", "Term", "Outstanding", "Actions"], pageRows("debtors", filtered).map((row) => [
    `<label class="check"><input type="checkbox" name="debtor" value="${row.id}" aria-label="Select ${row.name}"><span>${nameCell(row)}</span></label>`,
    row.term + (row.term === "First term" ? " " + status("Prior-term arrears") : ""), money(row.balance), `<div class="actions"><a href="#invoice/${row.id}">Open invoice</a>${action("Send reminder", "quiet")}</div>`,
  ])) : '<p class="muted">No outstanding invoices match this search.</p>';
}

function debtors() {
  return `${head("Debtors", "Find outstanding invoices and prepare targeted reminders.", action("Export debtors"))}
    <div class="filters"><label class="filter-scope wide-scope">Scope<select id="debtor-scope" aria-label="Scope"><option value="all">All outstanding terms</option><option value="term">Selected academic term only</option></select></label>${scope()}${classFilter()}
      <label class="search-field">Student name or admission number<input type="search" id="debtor-search" placeholder="Search debtors"></label>
    </div>
    <section class="panel">${section("Outstanding invoices", "", '<div class="actions"><span id="selected-count" aria-live="polite">0 selected</span><button id="prepare-reminders" class="button primary" data-action="Prepare reminders" disabled>Prepare reminders</button></div>')}
      <div id="debtor-rows">${debtorRows()}</div>${pagination("debtors")}
    </section>`;
}

function claimRows() {
  const search = document.querySelector("#claim-search")?.value.toLowerCase().trim() ?? "";
  const statusFilter = document.querySelector("#claim-status")?.value ?? "";
  const invoiceFilter = document.querySelector("#claim-invoice")?.value ?? "";
  const results = claims.filter((item) => (!statusFilter || item.status === statusFilter) && (!invoiceFilter || item.invoice.id === invoiceFilter)
    && `${item.invoice.name} ${item.invoice.admission} ${item.id}`.toLowerCase().includes(search));
  return pageRows("transfers", results, 2).map((item) => `<a class="entry" href="#verification/${item.id}" ${item === selectedClaim() ? 'aria-current="true"' : ""}><div>${nameCell(item.invoice)}<small>${item.id} · ${money(item.amount)}</small></div>${status(item.status)}</a>`).join("") || '<p class="muted">No matching transfers.</p>';
}

function verification() {
  const claim = selectedClaim();
  const row = claim.invoice;
  return `${head("Payment verification", "Review submitted transfers against the school’s bank statement.")}
    <div class="split verification"><section class="panel" id="claim-queue">${section("Transfer queue", pendingCount() + " awaiting verification")}
      <div class="queue-controls"><label>Search queue<input type="search" id="claim-search" placeholder="Student or claim reference"></label>
      <label>Transfer status<select id="claim-status" aria-label="Transfer status"><option value="">All statuses</option><option>Pending</option><option>Approved</option><option>Rejected</option></select></label>
      <label>Invoice reference<select id="claim-invoice" aria-label="Invoice reference"><option value="">All invoices</option>${claims.map((item) => `<option>${item.invoice.id}</option>`).join("")}</select></label></div>
      <div class="stack" id="claim-rows">${claimRows()}</div>${pagination("transfers")}
    </section>
    <section class="panel" id="claim-review"><a href="#verification" class="crumb claim-back">← Transfer queue</a>${section(row.name, claim.id, status(claim.status))}
      <dl class="definition"><div><dt>Claimed amount</dt><dd>${money(claim.amount)}</dd></div><div><dt>Invoice</dt><dd><a class="text-link" href="#invoice/${row.id}">${row.id}</a></dd></div>
        <div><dt>Payer</dt><dd>${claim.payer}</dd></div><div><dt>Transfer date</dt><dd>${claim.sent}</dd></div></dl>
      <div class="entry"><div><strong>Transfer evidence</strong><small>${claim.scan ?? "Scan complete"} · Bank reference ${claim.bank}</small></div>${claim.scan ? status(claim.scan) : action("View proof")}</div>
      <details><summary>Audit activity</summary><p class="muted">Claim submitted · ${claim.sent}. ${claim.status === "Pending" ? "Awaiting school review." : "Review decision recorded."}</p></details>
      ${claim.status === "Approved" ? `<div class="entry"><strong>Receipt</strong>${action("Open receipt")}${action("Recover receipt")}</div>` : ""}
      <form id="verify-form" class="stack" ${claim.status !== "Pending" ? "hidden" : ""}>
        <p class="review-note">Verify the account credited, the exact amount and the credit time. Matching records require review.</p>
        <div class="review-fields"><label>Confirmed amount (₦)<input name="amount" required inputmode="decimal" placeholder="Enter amount"></label>
          <label>Bank transaction ID (optional)<input name="bank-id" placeholder="Statement reference"></label>
          <label class="full">Bank credit date and time<input name="credit-time" type="datetime-local" required></label>
        </div>
        <label class="check"><input name="independent" type="checkbox" required> I independently verified the credit on the school’s bank statement.</label>
        <div class="actions">${action("Review possible matches")}<button class="button primary" type="submit" ${claim.status !== "Pending" ? "disabled" : ""}>Approve payment</button>${action("Reject submission")}</div>
      </form>
    </section></div>`;
}

function closeMenu() {
  rail.classList.remove("open");
  menu.setAttribute("aria-expanded", "false");
}

function render() {
  if (dialog.open) dialog.close();
  const route = location.hash.slice(1).split("/")[0] || "overview";
  const views = { overview, invoices: invoiceList, invoice: invoiceDetails, debtors, verification };
  const active = route === "invoice" ? "invoices" : route;
  document.querySelector("#app-links").innerHTML = ["Dashboard", "Admissions", "Students", "Academics", "Attendance", "Finance", "Reports", "Settings"].map((label) => `<div class="app-module ${label === "Finance" ? "current" : ""}">${icon(label === "Finance" ? "debtors" : "overview")} ${label}</div>`).join("");
  document.querySelector("#nav-links").innerHTML = destinations.map(([id, label]) => id === "fees"
    ? `<button class="button nav-button" data-action="Fees">${icon(id)} ${label}</button>`
    : `<a class="button nav-button" href="#${id}" ${id === active ? 'aria-current="page"' : ""}>${icon(id)} ${label}</a>`).join("")
    + `<details class="finance-more"><summary class="button nav-button">${icon("more")} More finance</summary><div class="destination-menu">${groups.map(([group, items]) => `<div><strong>${group}</strong>${items.map((label) => action(label, "quiet")).join("")}</div>`).join("")}</div></details>`;
  main.dataset.route = route;
  main.dataset.claim = String(location.hash.startsWith("#verification/"));
  main.innerHTML = (views[route] ?? overview)();
  closeMenu();
}

function updateSelection() {
  const count = main.querySelectorAll('[name="debtor"]:checked').length;
  document.querySelector("#selected-count").textContent = `${count} selected`;
  document.querySelector("#prepare-reminders").disabled = count === 0;
}
function openAction(title, message) {
  document.querySelector("#dialog-title").textContent = title;
  document.querySelector("#dialog-content").textContent = message;
  const fields = {
    "Prepare reminders": '<label>Channel<select><option>Existing approved email</option></select></label><label>Recipients<input value="Selected eligible invoices" readonly></label>',
    "Reject submission": '<label>Reason<textarea rows="3" placeholder="Document why credit could not be confirmed"></textarea></label>',
    "Generate invoices": '<label>Class<select><option>JSS 2A</option><option>All eligible classes</option></select></label><label>Term<select><option>Second term</option><option>First term</option></select></label>',
    "Manage payment links": '<div class="entry"><span>Invoice link</span><span class="pill good">Active</span></div><p>Existing link expiry, copy, replacement and revocation stay in this workflow.</p>',
    "Reports and exports": '<div class="entry"><strong>Finance summary</strong><span class="pill">Selected term</span></div><div class="entry">Collection trajectory and breakdown</div><div class="entry">Invoice and debtor exports</div>',
    "Review possible matches": '<div class="entry"><div><strong>Possible match · statement reference</strong><small>Review the linked payment and evidence before recording credit.</small></div><span class="pill warn">Review</span></div>',
    "View proof": '<div class="review-note">Fictional statement extract · Scan complete · Verified access required</div>',
  };
  document.querySelector("#dialog-fields").innerHTML = fields[title] ?? "";
  dialog.showModal();
}

menu.addEventListener("click", () => menu.setAttribute("aria-expanded", String(rail.classList.toggle("open"))));
document.querySelector("#theme").addEventListener("click", () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
});
const renderRows = {
  invoices: ["#invoice-rows", invoiceRows],
  debtors: ["#debtor-rows", debtorRows],
  transfers: ["#claim-rows", claimRows],
};
function refreshRows(name) {
  const [selector, rows] = renderRows[name];
  const target = document.querySelector(selector);
  if (!target) return;
  target.innerHTML = rows();
  if (name === "debtors") updateSelection();
}
main.addEventListener("input", (event) => {
  if (event.target.id === "student-search") document.querySelector("#student-results").innerHTML = studentResults(event.target.value);
  const name = { "ledger-search": "invoices", "debtor-search": "debtors", "claim-search": "transfers" }[event.target.id];
  if (name) {
    pages[name] = 0;
    refreshRows(name);
  }
});
main.addEventListener("change", (event) => {
  if (event.target.name === "debtor") updateSelection();
  if (event.target.matches("select")) {
    for (const name of Object.keys(renderRows)) {
      pages[name] = 0;
      refreshRows(name);
    }
    if (document.querySelector("#scope-metrics")) {
      document.querySelector("#scope-metrics").innerHTML = scopeMetrics(period());
      document.querySelector("#performance").innerHTML = performance(period());
      document.querySelector("#trajectory").innerHTML = trajectory(period());
      document.querySelector("#unapplied").textContent = money(summaries[period()].unapplied);
    }
  }
});
document.addEventListener("click", (event) => {
  const paging = event.target.closest("[data-page]");
  if (paging) {
    pages[paging.dataset.page] += Number(paging.dataset.delta);
    refreshRows(paging.dataset.page);
    return;
  }
  const title = event.target.closest("[data-action]")?.dataset.action;
  if (!title) return;
  const notes = {
    "Record payment": "Find the student, choose the target invoice or instalment, then record the school’s verified payment and open its receipt.",
    "Prepare reminders": `Preview ${main.querySelectorAll('[name="debtor"]:checked').length} selected recipient(s) in the existing reminder workflow before sending.`,
    "Review possible matches": "The production screen will show the current tenant-scoped evidence response before staff complete verification.",
    "Reports and exports": '<div class="entry"><strong>Finance summary</strong><span class="pill">Selected term</span></div><div class="entry">Collection trajectory and breakdown</div><div class="entry">Invoice and debtor exports</div>',
    "Review possible matches": '<div class="entry"><div><strong>Possible match · statement reference</strong><small>Review the linked payment and evidence before recording credit.</small></div><span class="pill warn">Review</span></div>',
    "View proof": "The production action uses the existing authorised proof endpoint and honours quarantine.",
    "Reject submission": "The existing rejection workflow requires a reason and controls whether the payer may correct the submission.",
  };
  openAction(title, notes[title] ?? "This control shows where the existing workflow would open. No financial data is written.");
});
main.addEventListener("submit", (event) => {
  event.preventDefault();
  const claim = selectedClaim();
  if (claim.status !== "Pending") return;
  openAction("Approval review", "In production, this continues through the existing audited bank-credit verification and duplicate checks. No payment was posted.");
});
window.addEventListener("hashchange", () => {
  render();
  window.scrollTo(0, 0);
  const review = location.hash.startsWith("#verification/") && window.innerWidth <= 700
    ? document.querySelector("#claim-review") : null;
  if (review) {
    review.tabIndex = -1;
    review.focus();
  } else {
    main.focus({ preventScroll: true });
  }
});
render();
