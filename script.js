// ===== Firebase (realtime shared storage) =====
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getFirestore,
  doc,
  collection,
  onSnapshot,
  setDoc,
  addDoc,
  deleteDoc,
  getDocs,
  query,
  orderBy,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig, ROOM_ID } from "./firebase-config.js";

const fbApp = initializeApp(firebaseConfig);
const db = getFirestore(fbApp);

// Firestore layout:
//   rooms/{ROOM_ID}              -> { people: [...] }
//   rooms/{ROOM_ID}/bills/{id}   -> { description, amount, paidBy, splitWith, createdAt }
const roomRef = doc(db, "rooms", ROOM_ID);
const billsRef = collection(db, "rooms", ROOM_ID, "bills");

// ===== Live state (mirrors Firestore) =====
let people = [];      // e.g. ["Alex", "Sam", "Jordan"]
let bills = [];       // { id, description, amount, paidBy, splitWith: [names] }

const CURRENCY = "₹";

// ===== Element references =====
const setupScreen = document.getElementById("setup-screen");
const setupForm = document.getElementById("setup-form");
const mainScreen = document.getElementById("main-screen");

const billForm = document.getElementById("bill-form");
const descriptionInput = document.getElementById("description");
const amountInput = document.getElementById("amount");
const paidBySelect = document.getElementById("paid-by");
const splitOptions = document.getElementById("split-options");

const balancesEl = document.getElementById("balances");
const billListEl = document.getElementById("bill-list");
const resetBtn = document.getElementById("reset-btn");

// ===== Realtime listeners: keep UI in sync across all devices =====
onSnapshot(roomRef, (snap) => {
  const data = snap.data();
  people = data && Array.isArray(data.people) ? data.people : [];

  if (people.length === 3) {
    setupScreen.classList.add("hidden");
    mainScreen.classList.remove("hidden");
    renderPeopleInputs();
    render();
  } else {
    setupScreen.classList.remove("hidden");
    mainScreen.classList.add("hidden");
  }
});

onSnapshot(query(billsRef, orderBy("createdAt", "asc")), (snap) => {
  bills = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  render();
});

// ===== Setup: name the 3 people =====
setupForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const names = [
    document.getElementById("name1").value.trim(),
    document.getElementById("name2").value.trim(),
    document.getElementById("name3").value.trim(),
  ];

  if (names.some((n) => n === "")) {
    alert("Please enter all 3 names.");
    return;
  }
  if (new Set(names.map((n) => n.toLowerCase())).size !== 3) {
    alert("Please use 3 different names.");
    return;
  }

  try {
    await setDoc(roomRef, { people: names }, { merge: true });
    // UI updates automatically via the onSnapshot listener above.
  } catch (err) {
    alert("Could not save names. Check your Firebase config.\n\n" + err.message);
  }
});


// ===== Build the "Paid by" + "Split between" controls =====
function renderPeopleInputs() {
  // Paid-by dropdown
  paidBySelect.innerHTML = "";
  people.forEach((name) => {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    paidBySelect.appendChild(opt);
  });

  // Split checkboxes (all checked by default)
  splitOptions.innerHTML = "";
  people.forEach((name) => {
    const label = document.createElement("label");
    label.className = "check-pill";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = name;
    cb.checked = true;

    const span = document.createElement("span");
    span.textContent = name;

    label.appendChild(cb);
    label.appendChild(span);
    splitOptions.appendChild(label);
  });
}

// ===== Add a bill =====
billForm.addEventListener("submit", async (e) => {
  e.preventDefault();

  const description = descriptionInput.value.trim();
  const amount = parseFloat(amountInput.value);
  const paidBy = paidBySelect.value;
  const splitWith = Array.from(
    splitOptions.querySelectorAll("input:checked")
  ).map((cb) => cb.value);

  if (!description) {
    alert("Please enter a description.");
    return;
  }
  if (!(amount > 0)) {
    alert("Please enter an amount greater than 0.");
    return;
  }
  if (splitWith.length === 0) {
    alert("Select at least one person to split with.");
    return;
  }

  try {
    await addDoc(billsRef, {
      description,
      amount,
      paidBy,
      splitWith,
      createdAt: serverTimestamp(),
    });
    billForm.reset();
    renderPeopleInputs(); // re-check all boxes after reset
    // List/balances refresh automatically via the onSnapshot listener.
  } catch (err) {
    alert("Could not save the bill.\n\n" + err.message);
  }
});

// ===== Delete a bill =====
async function deleteBill(id) {
  try {
    await deleteDoc(doc(billsRef, id));
  } catch (err) {
    alert("Could not delete the bill.\n\n" + err.message);
  }
}

// ===== Reset everything (delete all bills) =====
resetBtn.addEventListener("click", async () => {
  if (bills.length && !confirm("Delete all bills?")) return;
  try {
    const snap = await getDocs(billsRef);
    await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)));
  } catch (err) {
    alert("Could not reset.\n\n" + err.message);
  }
});

// ===== Calculate net balance per person =====
function computeNetBalances() {
  const net = {};
  people.forEach((p) => (net[p] = 0));

  bills.forEach((bill) => {
    const share = bill.amount / bill.splitWith.length;
    // Payer gets credited the full amount
    net[bill.paidBy] += bill.amount;
    // Everyone in the split owes their share
    bill.splitWith.forEach((p) => {
      net[p] -= share;
    });
  });

  return net; // positive = should receive, negative = owes
}

// ===== Simplify into fewest payments (greedy debtor/creditor match) =====
function simplifyDebts(net) {
  const EPS = 0.01;
  const debtors = [];   // owe money (negative)
  const creditors = []; // are owed money (positive)

  people.forEach((p) => {
    const bal = Math.round(net[p] * 100) / 100;
    if (bal < -EPS) debtors.push({ name: p, amount: -bal });
    else if (bal > EPS) creditors.push({ name: p, amount: bal });
  });

  const payments = [];
  let i = 0;
  let j = 0;

  while (i < debtors.length && j < creditors.length) {
    const debtor = debtors[i];
    const creditor = creditors[j];
    const pay = Math.min(debtor.amount, creditor.amount);

    payments.push({
      from: debtor.name,
      to: creditor.name,
      amount: Math.round(pay * 100) / 100,
    });

    debtor.amount -= pay;
    creditor.amount -= pay;

    if (debtor.amount <= EPS) i++;
    if (creditor.amount <= EPS) j++;
  }

  return payments;
}

// ===== All pairwise debts (every combination, netted per pair) =====
function computePairwiseDebts() {
  // owed[A][B] = total amount A owes B across all bills
  const owed = {};
  people.forEach((a) => {
    owed[a] = {};
    people.forEach((b) => (owed[a][b] = 0));
  });

  bills.forEach((bill) => {
    const share = bill.amount / bill.splitWith.length;
    bill.splitWith.forEach((p) => {
      if (p !== bill.paidBy) {
        owed[p][bill.paidBy] += share; // p owes the payer their share
      }
    });
  });

  // Net each unordered pair so we show a single direction per pair
  const debts = [];
  const EPS = 0.01;
  for (let x = 0; x < people.length; x++) {
    for (let y = x + 1; y < people.length; y++) {
      const a = people[x];
      const b = people[y];
      const diff = Math.round((owed[a][b] - owed[b][a]) * 100) / 100;
      if (diff > EPS) debts.push({ from: a, to: b, amount: diff });
      else if (diff < -EPS) debts.push({ from: b, to: a, amount: -diff });
    }
  }

  return debts;
}

// ===== Format money =====
function money(n) {
  const rounded = Math.round(n * 100) / 100;
  // Show no decimals if whole number, else 2 decimals
  return CURRENCY + (Number.isInteger(rounded) ? rounded : rounded.toFixed(2));
}

// ===== Render balances =====
function renderBalances() {
  if (bills.length === 0) {
    balancesEl.innerHTML = '<p class="empty">No bills yet — add one above.</p>';
    return;
  }

  const net = computeNetBalances();
  const payments = computePairwiseDebts();

  balancesEl.innerHTML = "";

  // --- Per-person summary: shows ALL people and where each one stands ---
  const summary = document.createElement("div");
  summary.className = "summary-group";
  people.forEach((name) => {
    const bal = Math.round(net[name] * 100) / 100;
    const row = document.createElement("div");
    row.className = "summary-row";

    let statusText;
    let statusClass;
    if (bal > 0.005) {
      statusText = `gets back ${money(bal)}`;
      statusClass = "pos";
    } else if (bal < -0.005) {
      statusText = `owes ${money(-bal)}`;
      statusClass = "neg";
    } else {
      statusText = "settled up";
      statusClass = "zero";
    }

    row.innerHTML =
      `<span class="summary-name">${escapeHtml(name)}</span>` +
      `<span class="summary-status ${statusClass}">${statusText}</span>`;
    summary.appendChild(row);
  });
  balancesEl.appendChild(summary);

  // --- Settlement: who pays whom, fewest payments ---
  if (payments.length === 0) {
    const settled = document.createElement("div");
    settled.className = "all-settled";
    settled.textContent = "✅ All settled up — nobody owes anything!";
    balancesEl.appendChild(settled);
    return;
  }

  const settleHead = document.createElement("h3");
  settleHead.className = "settle-head";
  settleHead.textContent = "Who pays whom";
  balancesEl.appendChild(settleHead);
  payments.forEach((p) => {
    const row = document.createElement("div");
    row.className = "balance-row";
    row.innerHTML =
      `<span>${escapeHtml(p.from)} owes ${escapeHtml(p.to)}</span>` +
      `<span class="amount">${money(p.amount)}</span>`;
    balancesEl.appendChild(row);
  });
}

// ===== Render bill list =====
function renderBillList() {
  if (bills.length === 0) {
    billListEl.innerHTML = '<li class="empty">No bills added yet.</li>';
    return;
  }

  billListEl.innerHTML = "";
  bills.forEach((bill) => {
    const li = document.createElement("li");
    li.className = "bill-item";

    const info = document.createElement("div");
    info.className = "bill-info";
    info.innerHTML =
      `<span class="bill-desc">${escapeHtml(bill.description)}</span>` +
      `<span class="bill-meta">${escapeHtml(bill.paidBy)} paid · split ${bill.splitWith.length}-way (${bill.splitWith
        .map(escapeHtml)
        .join(", ")})</span>`;

    const amount = document.createElement("span");
    amount.className = "bill-amount";
    amount.textContent = money(bill.amount);

    const del = document.createElement("button");
    del.className = "bill-delete";
    del.type = "button";
    del.setAttribute("aria-label", "Delete bill");
    del.textContent = "×";
    del.addEventListener("click", () => deleteBill(bill.id));

    li.appendChild(info);
    li.appendChild(amount);
    li.appendChild(del);
    billListEl.appendChild(li);
  });
}

// ===== Master render =====
function render() {
  renderBalances();
  renderBillList();
}

// ===== Helper: prevent HTML injection in names/descriptions =====
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
