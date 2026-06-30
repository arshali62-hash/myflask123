/* =========================================================
   EESA Billing — frontend logic
   Talks to the local Flask API at /api/... (no internet used,
   everything runs against 127.0.0.1).
   ========================================================= */

const API = ""; // same-origin, Flask serves both page and API

let rowCounter = 0;
let lastVoucher = null; // holds the generated voucher object before saving

// ---------- small helpers ----------
function money(n) {
  return "₹" + (Math.round(n * 100) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function showToast(msg, isError = false) {
  const toastEl = document.getElementById("toast");
  const toastBody = document.getElementById("toast-body");
  toastBody.textContent = msg;
  toastEl.classList.toggle("bg-danger", isError);
  toastEl.classList.toggle("text-white", true);
  const toast = new bootstrap.Toast(toastEl, { delay: 3200 });
  toast.show();
}

function numberToWordsINR(num) {
  // Indian numbering (lakh/crore) word conversion for amounts in words
  const a = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
    "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const b = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

  function inWords(n) {
    if (n < 20) return a[n];
    if (n < 100) return b[Math.floor(n / 10)] + (n % 10 ? " " + a[n % 10] : "");
    if (n < 1000) return a[Math.floor(n / 100)] + " Hundred" + (n % 100 ? " " + inWords(n % 100) : "");
    return "";
  }

  let n = Math.floor(num);
  if (n === 0) return "Zero Rupees Only";
  let crore = Math.floor(n / 10000000); n %= 10000000;
  let lakh = Math.floor(n / 100000); n %= 100000;
  let thousand = Math.floor(n / 1000); n %= 1000;
  let rest = n;

  let parts = [];
  if (crore) parts.push(inWords(crore) + " Crore");
  if (lakh) parts.push(inWords(lakh) + " Lakh");
  if (thousand) parts.push(inWords(thousand) + " Thousand");
  if (rest) parts.push(inWords(rest));
  return parts.join(" ") + " Rupees Only";
}

// ---------- tabs — Bootstrap handles pill switching, we just hook into its events ----------
document.querySelectorAll('[data-bs-toggle="pill"]').forEach(btn => {
  btn.addEventListener("shown.bs.tab", () => {
    if (btn.dataset.panel === "panel-records") {
      loadRecentVouchers();
      loadTotalSales();
    }
  });
});

// ---------- item rows ----------
const UNIT_OPTIONS = [
  // General / Services
  "Nos", "Job", "Lump Sum", "Hour", "Day", "Set", "Page",
  // Area
  "Sq.ft", "Sq.m", "Sq.yd",
  // Land (J&K / Indian)
  "Kanal", "Marla", "Bigha", "Gunta", "Acre", "Hectare",
  // Volume / Solid
  "Cu.m", "Cu.ft", "Brass",
  // Length
  "R.m (Running Meter)", "Meter", "Feet", "Inch",
  // Weight
  "Kg", "Ton", "Quintal", "Bag",
  // Liquid
  "Litre", "ML", "Gallon",
];

function unitOptionsHtml(selected) {
  return UNIT_OPTIONS.map(u =>
    `<option value="${u}" ${u === selected ? "selected" : ""}>${u}</option>`
  ).join("");
}

function addItemRow(desc = "", qty = 1, unit = "Nos", rate = 0) {
  rowCounter++;
  const id = "row" + rowCounter;
  const tr = document.createElement("tr");
  tr.id = id;
  tr.innerHTML = `
    <td><input type="text" class="item-desc" value="${desc}" placeholder="e.g. Site survey, AutoCAD drawing, server setup" /></td>
    <td class="col-qty"><input type="number" class="item-qty" min="0" step="any" value="${qty}" /></td>
    <td class="col-unit"><select class="item-unit">${unitOptionsHtml(unit)}</select></td>
    <td class="col-rate"><input type="number" class="item-rate" min="0" step="any" value="${rate}" /></td>
    <td class="col-amt amt-cell item-amt">₹0.00</td>
    <td class="col-remove"><button class="remove-row-btn" type="button" title="Remove row">✕</button></td>
  `;
  document.getElementById("items-body").appendChild(tr);

  tr.querySelectorAll(".item-qty, .item-rate").forEach(inp => inp.addEventListener("input", recalcTotals));
  tr.querySelector(".remove-row-btn").addEventListener("click", () => { tr.remove(); recalcTotals(); });
  recalcTotals();
}

document.getElementById("add-row-btn").addEventListener("click", () => addItemRow());

function recalcTotals() {
  let subtotal = 0;
  document.querySelectorAll("#items-body tr").forEach(tr => {
    const qty = parseFloat(tr.querySelector(".item-qty").value) || 0;
    const rate = parseFloat(tr.querySelector(".item-rate").value) || 0;
    const amt = qty * rate;
    tr.querySelector(".item-amt").textContent = money(amt);
    subtotal += amt;
  });
  const discPct = parseFloat(document.getElementById("discount-pct").value) || 0;
  const gstPct = parseFloat(document.getElementById("gst-pct").value) || 0;
  const discAmt = subtotal * (discPct / 100);
  const taxable = subtotal - discAmt;
  const gstAmt = taxable * (gstPct / 100);
  const grand = taxable + gstAmt;

  document.getElementById("sum-subtotal").textContent = money(subtotal);
  document.getElementById("sum-discount").textContent = "−" + money(discAmt);
  document.getElementById("sum-gst").textContent = "+" + money(gstAmt);
  document.getElementById("sum-grand").textContent = money(grand);

  return { subtotal, discAmt, gstAmt, grand };
}

document.getElementById("discount-pct").addEventListener("input", recalcTotals);
document.getElementById("gst-pct").addEventListener("input", recalcTotals);

// seed with 3 blank rows on load
addItemRow();
addItemRow();
addItemRow();

// ---------- generate voucher (preview) ----------
document.getElementById("generate-btn").addEventListener("click", () => {
  const name = document.getElementById("cust-name").value.trim();
  const phone = document.getElementById("cust-phone").value.trim();

  if (!name || !phone) {
    showToast("Customer name and phone are required.", true);
    return;
  }

  const items = [];
  document.querySelectorAll("#items-body tr").forEach(tr => {
    const desc = tr.querySelector(".item-desc").value.trim();
    const qty = parseFloat(tr.querySelector(".item-qty").value) || 0;
    const unit = tr.querySelector(".item-unit").value;
    const rate = parseFloat(tr.querySelector(".item-rate").value) || 0;
    if (desc && qty > 0) items.push({ desc, qty, unit, rate, amount: qty * rate });
  });

  if (items.length === 0) {
    showToast("Add at least one item with a description and quantity.", true);
    return;
  }

  const totals = recalcTotals();
  const now = new Date();

  lastVoucher = {
    voucher_no: "EESA-" + now.getFullYear() + "-" + String(Date.now()).slice(-6),
    date: now.toLocaleDateString("en-IN"),
    customer: {
      name, phone,
      address: document.getElementById("cust-address").value.trim(),
      gstin: document.getElementById("cust-gstin").value.trim()
    },
    payment_mode: document.getElementById("payment-mode").value,
    items,
    discount_pct: parseFloat(document.getElementById("discount-pct").value) || 0,
    gst_pct: parseFloat(document.getElementById("gst-pct").value) || 0,
    notes: document.getElementById("voucher-notes").value.trim(),
    subtotal: totals.subtotal,
    discount_amt: totals.discAmt,
    gst_amt: totals.gstAmt,
    grand_total: totals.grand
  };

  renderVoucher(lastVoucher);
  document.getElementById("voucher-wrap").style.display = "block";
  document.getElementById("save-btn").disabled = false;
  document.getElementById("print-btn").disabled = false;
  document.getElementById("voucher-wrap").scrollIntoView({ behavior: "smooth", block: "start" });
});

function renderVoucher(v) {
  document.getElementById("v-number").textContent = v.voucher_no;
  document.getElementById("v-date").textContent = v.date;
  document.getElementById("v-cust-name").textContent = v.customer.name;
  document.getElementById("v-cust-address").textContent = v.customer.address || "—";
  document.getElementById("v-cust-phone").textContent = v.customer.phone;
  document.getElementById("v-cust-gstin").textContent = v.customer.gstin || "—";
  document.getElementById("v-pay-mode").textContent = v.payment_mode;

  const body = document.getElementById("v-items-body");
  body.innerHTML = "";
  v.items.forEach((it, i) => {
    const row = document.createElement("tr");
    row.innerHTML = `<td>${i + 1}</td><td>${it.desc}</td><td class="num">${it.qty}</td><td class="num">${it.unit || "Nos"}</td><td class="num">${money(it.rate)}</td><td class="num">${money(it.amount)}</td>`;
    body.appendChild(row);
  });

  document.getElementById("v-subtotal").textContent = money(v.subtotal);
  document.getElementById("v-discount").textContent = "−" + money(v.discount_amt);
  document.getElementById("v-gst").textContent = "+" + money(v.gst_amt);
  document.getElementById("v-grand").textContent = money(v.grand_total);
  document.getElementById("v-words").textContent = numberToWordsINR(v.grand_total);
  document.getElementById("v-notes").textContent = v.notes ? ("Note: " + v.notes) : "";
}

// ---------- save to MongoDB via Flask API ----------
document.getElementById("save-btn").addEventListener("click", async () => {
  if (!lastVoucher) return;
  try {
    const res = await fetch(API + "/api/vouchers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(lastVoucher)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Save failed");
    showToast("Voucher saved to records: " + lastVoucher.voucher_no);
    document.getElementById("save-btn").disabled = true;
  } catch (err) {
    showToast("Could not save: " + err.message, true);
  }
});

document.getElementById("print-btn").addEventListener("click", () => window.print());

document.getElementById("reset-btn").addEventListener("click", () => {
  document.getElementById("cust-name").value = "";
  document.getElementById("cust-phone").value = "";
  document.getElementById("cust-address").value = "";
  document.getElementById("cust-gstin").value = "";
  document.getElementById("cust-search").value = "";
  document.getElementById("voucher-notes").value = "";
  document.getElementById("discount-pct").value = 0;
  document.getElementById("gst-pct").value = 18;
  document.getElementById("items-body").innerHTML = "";
  addItemRow(); addItemRow(); addItemRow();
  document.getElementById("voucher-wrap").style.display = "none";
  document.getElementById("save-btn").disabled = true;
  document.getElementById("print-btn").disabled = true;
  lastVoucher = null;
});

// ---------- customer search (autocomplete while billing) ----------
let custSearchTimer = null;
document.getElementById("cust-search").addEventListener("input", (e) => {
  clearTimeout(custSearchTimer);
  const q = e.target.value.trim();
  const box = document.getElementById("cust-search-results");
  if (q.length < 2) { box.style.display = "none"; box.innerHTML = ""; return; }
  custSearchTimer = setTimeout(async () => {
    try {
      const res = await fetch(API + "/api/customers/search?q=" + encodeURIComponent(q));
      const data = await res.json();
      if (data.results && data.results.length) {
        box.innerHTML = data.results.slice(0, 6).map(c =>
          `<div class="dropdown-row" data-name="${c.name}" data-phone="${c.phone}" data-address="${(c.address || "").replace(/"/g, '&quot;')}" data-gstin="${c.gstin || ""}">
            <i class="bi bi-person-fill me-1"></i>${c.name} — ${c.phone}
          </div>`
        ).join("");
        box.style.display = "block";
        box.querySelectorAll(".dropdown-row").forEach(el => {
          el.addEventListener("click", () => {
            document.getElementById("cust-name").value = el.dataset.name;
            document.getElementById("cust-phone").value = el.dataset.phone;
            document.getElementById("cust-address").value = el.dataset.address;
            document.getElementById("cust-gstin").value = el.dataset.gstin;
            box.style.display = "none";
          });
        });
      } else {
        box.innerHTML = `<div style="color:#5a5f72;font-size:.82rem;">No matching customer — this will be saved as new.</div>`;
        box.style.display = "block";
      }
    } catch (err) { box.style.display = "none"; }
  }, 300);
});

// ---------- records panel ----------
let recordsPage = 1;
const PAGE_SIZE = 20;

async function loadTotalSales() {
  const amountEl = document.getElementById("total-sales-amount");
  const countEl = document.getElementById("total-sales-count");
  try {
    const res = await fetch(API + "/api/sales/total");
    const data = await res.json();
    amountEl.textContent = money(data.total_revenue || 0);
    const count = data.voucher_count || 0;
    countEl.textContent = `across ${count.toLocaleString("en-IN")} voucher${count === 1 ? "" : "s"}`;
  } catch (err) {
    amountEl.textContent = "₹0.00";
    countEl.textContent = "could not load";
  }
}

async function loadRecentVouchers(query = "") {
  const area = document.getElementById("records-area");
  area.innerHTML = `<div class="empty-state">Loading…</div>`;
  try {
    const url = query
      ? `${API}/api/vouchers/search?q=${encodeURIComponent(query)}&page=${recordsPage}&limit=${PAGE_SIZE}`
      : `${API}/api/vouchers/recent?page=${recordsPage}&limit=${PAGE_SIZE}`;
    const res = await fetch(url);
    const data = await res.json();

    if (!data.results || data.results.length === 0) {
      area.innerHTML = `<div class="empty-state">No vouchers found yet. Create one from "New Voucher".</div>`;
      document.getElementById("records-pagination").style.display = "none";
      return;
    }

    let html = `<table class="table table-sm table-hover"><thead><tr>
      <th>Voucher No.</th><th>Date</th><th>Customer</th><th>Phone</th><th>Total (₹)</th><th>Payment</th>
    </tr></thead><tbody>`;
    data.results.forEach(v => {
      html += `<tr>
        <td>${v.voucher_no}</td>
        <td>${v.date}</td>
        <td>${v.customer.name}</td>
        <td>${v.customer.phone}</td>
        <td>${money(v.grand_total)}</td>
        <td>${v.payment_mode}</td>
      </tr>`;
    });
    html += `</tbody></table>`;
    area.innerHTML = html;

    document.getElementById("records-pagination").style.display = "flex";
    document.getElementById("page-label").textContent = `Page ${recordsPage} of ${Math.max(1, Math.ceil((data.total || data.results.length) / PAGE_SIZE))}`;
  } catch (err) {
    area.innerHTML = `<div class="empty-state">Could not load records: ${err.message}</div>`;
  }
}

document.getElementById("records-search-btn").addEventListener("click", () => {
  recordsPage = 1;
  loadRecentVouchers(document.getElementById("records-search").value.trim());
});
document.getElementById("records-search").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { recordsPage = 1; loadRecentVouchers(e.target.value.trim()); }
});
document.getElementById("records-clear-btn").addEventListener("click", () => {
  document.getElementById("records-search").value = "";
  recordsPage = 1;
  loadRecentVouchers();
});
document.getElementById("prev-page-btn").addEventListener("click", () => {
  if (recordsPage > 1) { recordsPage--; loadRecentVouchers(document.getElementById("records-search").value.trim()); }
});
document.getElementById("next-page-btn").addEventListener("click", () => {
  recordsPage++; loadRecentVouchers(document.getElementById("records-search").value.trim());
});

// ---------- database connection status ----------
async function checkDbStatus() {
  const pill = document.getElementById("db-status");
  try {
    const res = await fetch(API + "/api/health");
    const data = await res.json();
    if (data.mongo_connected) {
      pill.textContent = `Connected · ${data.customer_count.toLocaleString("en-IN")} customers in database`;
      pill.classList.remove("offline", "error");
    } else {
      pill.textContent = "Database not connected";
      pill.classList.add("error");
      pill.classList.remove("offline");
    }
  } catch (err) {
    pill.textContent = "Backend not running";
    pill.classList.add("error");
  }
}
checkDbStatus();
setInterval(checkDbStatus, 15000);
