"use strict";

const main = document.querySelector("#content");
const rail = document.querySelector("#navigation");
const menu = document.querySelector("#menu");
const dialog = document.querySelector("#action-dialog");
const money = (value) => new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", maximumFractionDigits: 0 }).format(value);
const routes = [
  ["", [["overview", "Overview"]]],
  ["Collections", [["invoices", "Invoices"], ["verification", "Payment verification"], ["debtors", "Debtors"], ["", "Payment reminders"], ["", "Record payment"]]],
  ["Billing", [["", "Fees"], ["", "Extra charges"], ["", "Discounts"]]],
  ["Expenditure", [["", "Expenses"], ["", "Payroll"]]],
  ["Configuration", [["", "Payment settings"]]],
];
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
  { id: "VF-T0143", invoice: invoices[1], amount: 98000, payer: "S. Nwosu", sent: "17 Feb 2026 · 15:09 WAT", bank: "0025418837", status: "Pending" },
];
const pendingCount = () => claims.filter((claim) => claim.status === "Pending").length;
const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const action = (label, style = "") => `<button type="button" class="button ${style}" data-action="${label}">${label}</button>`;
const link = (target, label, style = "") => `<a class="button ${style}" href="#${target}">${label}</a>`;
const status = (text) => `<span class="pill ${["Paid", "Approved"].includes(text) ? "good" : ["Pending", "Part paid", "Unpaid"].includes(text) ? "warn" : ""}">${text}</span>`;
const head = (title, detail, actions = "") => `<header class="title"><div><h1>${title}</h1><p>${detail}</p></div><div class="actions">${actions}</div></header>`;
const section = (title, detail = "", right = "") => `<div class="section-head"><div><h2>${title}</h2>${detail ? `<p>${detail}</p>` : ""}</div>${right}</div>`;
const metric = (title, value, detail, marked = false) => `<div class="metric ${marked ? "marked" : ""}"><h3>${title}</h3><strong>${money(value)}</strong><small>${detail}</small></div>`;
const table = (headers, rows) => `<table role="table"><thead role="rowgroup"><tr role="row">${headers.map((header) => `<th role="columnheader" scope="col">${header}</th>`).join("")}</tr></thead><tbody role="rowgroup">${rows.map((row) => `<tr role="row">${row.map((value, index) => `<td role="cell" data-label="${headers[index]}">${value}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
const scope = () => `<label class="filter-scope">Academic year<select id="year" aria-label="Academic year"><option>2025 / 2026</option></select></label>
<label class="filter-scope">Term<select id="term" aria-label="Term"><option>Second term</option><option>First term</option></select></label>`;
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

function overview() {
  return `${head("Finance overview", "Billing, collections and payments requiring attention.",
    action("Export report") + action("Record payment", "primary"))}
    <div class="filters">${scope()}</div>
    <div class="metrics" id="scope-metrics">${scopeMetrics("Second term")}</div>
    <div class="split overview-split">
      <div class="stack">
        <section class="panel student-panel">${section("Find a student", "Open current invoices and earlier outstanding balances.")}
          <label>Student name or admission number<input id="student-search" type="search" placeholder="e.g. Adeleke or VF-0241"></label>
          <div class="results" id="student-results">${studentResults()}</div>
        </section>
        <section class="panel">${section("Collection by class", "", '<a class="text-link" href="#debtors">View debtors →</a>')}
          <div id="performance" class="performance">${performance("Second term")}</div>
        </section>
      </div>
      <div class="stack">
        <section class="panel attention-panel">${section("Needs attention")}${attention()}<div class="entry"><div><strong>Overdue invoices</strong><small>Prior-term arrears are included in Debtors.</small></div><a href="#debtors" class="text-link">Review →</a></div></section>
        <section class="panel">${section("Daily tasks")}
          <div class="entry"><a href="#invoices" class="text-link">Browse invoices</a><span aria-hidden="true">→</span></div>
          <div class="entry"><a href="#debtors" class="text-link">Find overdue balances</a><span aria-hidden="true">→</span></div>
          <div class="entry">${action("Review reminder runs", "quiet")}</div>
        </section>
      </div>
    </div>`;
}

function scopeMetrics(term) {
  return term === "First term"
    ? metric("Billed", 7100000, term) + metric("Collected", 6100000, "Posted payments", true) + metric("Outstanding", 1000000, "Unpaid invoice balances")
    : metric("Billed", 8420000, term) + metric("Collected", 6385000, "Posted payments", true) + metric("Outstanding", 2035000, "Unpaid invoice balances");
}

function performance(term) {
  return (term === "First term" ? [["Primary", 91], ["Junior secondary", 85], ["Senior secondary", 79]]
    : [["Primary", 84], ["Junior secondary", 72], ["Senior secondary", 68]])
    .map(([name, value]) => `<div><p><strong>${name}</strong><span>${value}% collected</span></p><div class="progress"><span style="width:${value}%"></span></div></div>`).join("");
}

function invoiceRows() {
  const q = document.querySelector("#ledger-search")?.value.trim().toLowerCase() ?? "";
  const filter = document.querySelector("#invoice-status")?.value ?? "";
  const rows = invoices.filter((row) => row.term === period()
    && (!filter || filter === row.status)
    && `${row.name} ${row.admission} ${row.id}`.toLowerCase().includes(q));
  return rows.length ? table(["Student", "Invoice", "Status", "Billed", "Outstanding", "Due date"], rows.map((row) => [
    `<a href="#invoice/${row.id}">${row.name}</a><small>${row.admission} · ${row.className}</small>`,
    `<a href="#invoice/${row.id}">${row.id}</a>`, status(row.status) + (claims.some((c) => c.invoice.id === row.id && c.status === "Pending") ? "<small>Transfer awaiting review</small>" : ""),
    money(row.billed), money(row.balance), row.due,
  ])) : '<p class="muted">No invoices match these filters.</p>';
}

function invoiceList() {
  return `${head("Invoices", "Issue bills and follow up on what families owe.", action("Export invoices") + action("Generate invoices", "primary"))}
    <div class="filters">${scope()}
      <label class="search-field">Student or invoice<input type="search" id="ledger-search" placeholder="Search name, admission or invoice"></label>
      <label>Status<select id="invoice-status" aria-label="Status"><option value="">All statuses</option><option>Paid</option><option>Part paid</option><option>Unpaid</option></select></label>
    </div><section class="panel">${section("Invoice register")}<div id="invoice-rows">${invoiceRows()}</div></section>`;
}

function invoiceDetails() {
  const row = selectedInvoice();
  const claim = claims.find((item) => item.invoice.id === row.id && item.status === "Pending");
  const isExample = row.id === invoices[0].id;
  return `<a class="crumb" href="#invoices">← All invoices</a>
    ${head(row.id, `${row.name} · ${row.admission} · ${row.className}`, action("Print invoice") + (row.balance ? action("Record payment", "primary") : ""))}
    <div class="metrics">${metric("Invoice total", row.billed, row.term)}${metric("Paid", row.paid, "Allocated payments")}${metric("Outstanding", row.balance, row.status, true)}</div>
    <div class="split"><div class="stack">
      <section class="panel">${section("Charges", row.due ? `Due ${row.due}` : "", status(row.status))}
        ${table(["Description", "Amount"], isExample ? [["Tuition", money(110000)], ["Learning materials", money(15000)]] : [["School fees", money(row.billed)]])}
      </section>
      <section class="panel">${section("Payments and receipts")}
        ${row.paid ? `<div class="entry"><div><strong>${money(row.paid)}</strong><small>Posted payment · Bank transfer</small></div>${action("View receipt")}</div>` : "<p class='muted'>No payments have been posted.</p>"}
        <details><summary>Reconciliation and refunds</summary><p class="muted">Review authorised payment, refund and reconciliation actions.</p></details>
      </section>
    </div><div class="stack">
      ${claim ? `<a class="attention" href="#verification/${claim.id}"><span><strong>${money(claim.amount)} awaiting verification</strong><small>Pending transfer · ${claim.id}</small></span><span aria-hidden="true">→</span></a>` : ""}
      <section class="panel">${section("Collection actions")}
        <div class="chip-list">${row.balance ? action("Send reminder") + action("Manage payment links") : ""}</div>
        <details><summary>Instalments</summary><p class="muted">Review the schedule, requests and eligible payment targets.</p></details>
        <details><summary>Invoice history</summary><p class="muted">Keep issue, cancellation and receipt records accessible here.</p></details>
      </section>
    </div></div>`;
}

function debtorRows() {
  const q = document.querySelector("#debtor-search")?.value.trim().toLowerCase() ?? "";
  const filtered = invoices.filter((item) => item.balance && `${item.name} ${item.admission}`.toLowerCase().includes(q));
  return filtered.length ? table(["Student", "Term", "Outstanding", "Actions"], filtered.map((row) => [
    `<label class="check"><input type="checkbox" name="debtor" value="${row.id}" aria-label="Select ${row.name}"><span>${nameCell(row)}</span></label>`,
    row.term, money(row.balance), `<a href="#invoice/${row.id}">Open invoice</a>`,
  ])) : '<p class="muted">No outstanding invoices match this search.</p>';
}

function debtors() {
  return `${head("Debtors", "Find outstanding invoices and prepare targeted reminders.", action("Export debtors"))}
    <div class="filters"><label class="filter-scope">Scope<select><option>All outstanding terms</option></select></label>
      <label class="search-field">Student name or admission number<input type="search" id="debtor-search" placeholder="Search debtors"></label>
    </div>
    <section class="panel">${section("Outstanding invoices", "", '<div class="actions"><span id="selected-count" aria-live="polite">0 selected</span><button id="prepare-reminders" class="button primary" data-action="Prepare reminders" disabled>Prepare reminders</button></div>')}
      <div id="debtor-rows">${debtorRows()}</div>
    </section>`;
}

function verification() {
  const claim = selectedClaim();
  const row = claim.invoice;
  return `${head("Payment verification", "Review submitted transfers against the school’s bank statement.")}
    <div class="split verification"><section class="panel">${section("Transfer queue", pendingCount() + " awaiting verification")}
      <div class="stack">${claims.map((item) => `<a class="entry" href="#verification/${item.id}" ${item === claim ? 'aria-current="true"' : ""}><div>${nameCell(item.invoice)}<small>${item.id} · ${money(item.amount)}</small></div>${status(item.status)}</a>`).join("")}</div>
    </section>
    <section class="panel" id="claim-review">${section(row.name, claim.id, status(claim.status))}
      <dl class="definition"><div><dt>Claimed amount</dt><dd>${money(claim.amount)}</dd></div><div><dt>Invoice</dt><dd><a class="text-link" href="#invoice/${row.id}">${row.id}</a></dd></div>
        <div><dt>Payer</dt><dd>${claim.payer}</dd></div><div><dt>Transfer date</dt><dd>${claim.sent}</dd></div></dl>
      <div class="entry"><div><strong>Transfer evidence</strong><small>Supporting document · Bank reference ${claim.bank}</small></div>${action("View proof")}</div>
      <form id="verify-form" class="stack">
        <p class="review-note">Verify the account credited, the exact amount and the credit time. Matching records require review.</p>
        <div class="review-fields"><label>Confirmed amount (₦)<input name="amount" required inputmode="decimal" placeholder="Enter amount"></label>
          <label>Bank transaction ID (optional)<input name="bank-id" placeholder="Enter statement reference"></label>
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
  const route = location.hash.slice(1).split("/")[0] || "overview";
  const views = { overview, invoices: invoiceList, invoice: invoiceDetails, debtors, verification };
  const active = route === "invoice" ? "invoices" : route;
  document.querySelector("#nav-links").innerHTML = routes.map(([heading, items]) => `<div class="nav-group">${heading && `<h2>${heading}</h2>`}${items.map(([id, label]) => id
    ? `<a href="#${id}" ${id === active ? 'aria-current="page"' : ""}>${label}</a>`
    : `<span data-unbuilt>${label}</span>`).join("")}</div>`).join("");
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
  dialog.showModal();
}

menu.addEventListener("click", () => menu.setAttribute("aria-expanded", String(rail.classList.toggle("open"))));
document.querySelector("#theme").addEventListener("click", () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
});
main.addEventListener("input", (event) => {
  if (event.target.id === "student-search") document.querySelector("#student-results").innerHTML = studentResults(event.target.value);
  if (event.target.id === "ledger-search") document.querySelector("#invoice-rows").innerHTML = invoiceRows();
  if (event.target.id === "debtor-search") {
    document.querySelector("#debtor-rows").innerHTML = debtorRows();
    updateSelection();
  }
});
main.addEventListener("change", (event) => {
  if (event.target.name === "debtor") updateSelection();
  if (event.target.id === "invoice-status" || event.target.id === "term") {
    const ledger = document.querySelector("#invoice-rows");
    if (ledger) ledger.innerHTML = invoiceRows();
    if (document.querySelector("#scope-metrics")) {
      document.querySelector("#scope-metrics").innerHTML = scopeMetrics(period());
      document.querySelector("#performance").innerHTML = performance(period());
    }
  }
});
main.addEventListener("click", (event) => {
  const title = event.target.closest("[data-action]")?.dataset.action;
  if (!title) return;
  const notes = {
    "Record payment": "Find the student, choose the target invoice or instalment, then record the school’s verified payment and open its receipt.",
    "Prepare reminders": `Preview ${main.querySelectorAll('[name="debtor"]:checked').length} selected recipient(s) in the existing reminder workflow before sending.`,
    "Review possible matches": "The production screen will show the current tenant-scoped evidence response before staff complete verification.",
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
