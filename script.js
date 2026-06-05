// ===== Firebase (realtime shared storage) =====
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  initializeFirestore,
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
import { firebaseConfig } from "./firebase-config.js";

const fbApp = initializeApp(firebaseConfig);
// Auto-detect long-polling so realtime sync also works on mobile browsers and
// networks that block Firestore's default WebChannel streaming transport.
const db = initializeFirestore(fbApp, {
  experimentalAutoDetectLongPolling: true,
});

// Firestore layout:
//   groups/{groupId}              -> { name, people: [...], createdAt }
//   groups/{groupId}/bills/{id}   -> { description, amount, paidBy, splitWith, createdAt }
const groupsRef = collection(db, "groups");
const settlementsRef = collection(db, "settlements");

// These point at the currently-open group (set in openGroup()).
let roomRef = null;
let billsRef = null;

// ===== Live state (mirrors Firestore) =====
let groups = [];      // [{ id, name, people, ... }]
let people = [];      // members of the open group
let bills = [];       // bills of the open group
let settlements = []; // overall cross-group settlements

let currentGroupId = null;
let unsubGroup = null; // listener cleanup for the open group
let unsubBills = null;

const CURRENCY = "₹";

// ===== Password gate for delete actions =====
// Anything destructive (deleting a group, a bill, or resetting bills) must pass
// through here first. Change DELETE_PASSWORD to set your own secret.
const DELETE_PASSWORD = "1234";
function requireDeletePassword() {
  const entry = prompt("Enter password to delete:");
  if (entry === null) return false; // user cancelled
  if (entry !== DELETE_PASSWORD) {
    toast("Wrong password. Nothing was deleted.", "error");
    return false;
  }
  return true;
}

// ===== Element references =====
const homeScreen = document.getElementById("home-screen");
const overallCard = document.getElementById("overall-card");
const overallBalancesEl = document.getElementById("overall-balances");
const groupListEl = document.getElementById("group-list");
const createGroupBtn = document.getElementById("create-group-btn");
const createGroupForm = document.getElementById("create-group-form");
const newGroupNameInput = document.getElementById("new-group-name");
const cancelGroupBtn = document.getElementById("cancel-group-btn");
const groupTitleEl = document.getElementById("group-title");

const setupScreen = document.getElementById("setup-screen");
const setupForm = document.getElementById("setup-form");
const memberInputs = document.getElementById("member-inputs");
const addMemberBtn = document.getElementById("add-member-btn");
const mainScreen = document.getElementById("main-screen");

const billForm = document.getElementById("bill-form");
const descriptionInput = document.getElementById("description");
const amountInput = document.getElementById("amount");
const paidBySelect = document.getElementById("paid-by");
const splitOptions = document.getElementById("split-options");

const balancesEl = document.getElementById("balances");
const billListEl = document.getElementById("bill-list");
const resetBtn = document.getElementById("reset-btn");

// ===== Screen switching =====
function applyScreen(name) {
  homeScreen.classList.toggle("hidden", name !== "home");
  overallCard.classList.toggle("hidden", name !== "home");
  setupScreen.classList.toggle("hidden", name !== "setup");
  mainScreen.classList.toggle("hidden", name !== "main");
  window.scrollTo({ top: 0 });
}

function showScreen(name) {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Native-feeling crossfade/slide when the browser supports View Transitions
  // (iOS Safari 18+, Chrome). Falls back to a CSS entrance animation elsewhere.
  if (!reduceMotion && document.startViewTransition) {
    document.startViewTransition(() => applyScreen(name));
    return;
  }

  applyScreen(name);
  if (reduceMotion) return;

  const el =
    name === "home" ? homeScreen : name === "setup" ? setupScreen : mainScreen;
  if (!el) return;
  el.classList.remove("screen-enter");
  void el.offsetWidth; // restart the animation
  el.classList.add("screen-enter");
  el.addEventListener(
    "animationend",
    () => el.classList.remove("screen-enter"),
    { once: true }
  );
}

// ===== Toast notifications (non-blocking feedback) =====
const toastRoot = document.getElementById("toast-root");
function toast(message, type = "success") {
  if (!toastRoot) return;
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  const icon = type === "error" ? "!" : type === "info" ? "i" : "\u2713";
  el.innerHTML =
    `<span class="toast-icon">${icon}</span><span>${escapeHtml(message)}</span>`;
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.classList.add("toast-out");
    el.addEventListener("animationend", () => el.remove(), { once: true });
  }, 2600);
}

// ===== Home: live list of all groups =====
onSnapshot(query(groupsRef, orderBy("createdAt", "asc")), (snap) => {
  groups = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  // Favourited groups float to the top; the rest keep newest-first order.
  groups.sort((a, b) => {
    const fav = (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0);
    if (fav !== 0) return fav;
    return (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0);
  });
  renderGroupList();
  renderOverallBalances();
});

// Live overall settlements (cross-group); re-render overall when they change.
onSnapshot(settlementsRef, (snap) => {
  settlements = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  renderOverallBalances();
});
function renderGroupList() {
  if (groups.length === 0) {
    groupListEl.innerHTML =
      '<div class="group-empty">' +
      '<div class="group-empty-icon">👥</div>' +
      '<p class="group-empty-title">No groups yet</p>' +
      '<p class="group-empty-sub">Tap the “+” button to start splitting expenses.</p>' +
      "</div>";
    return;
  }

  groupListEl.innerHTML = "";
  groups.forEach((g) => {
    const name = g.name || "Untitled group";
    const members = Array.isArray(g.people) ? g.people : [];

    const card = document.createElement("div");
    card.className = "group-card";

    const memberText = members.length
      ? `${members.length} member${members.length === 1 ? "" : "s"} · ${members.join(", ")}`
      : "No members yet";

    const main = document.createElement("button");
    main.className = "group-card-main";
    main.type = "button";

    const avatar = document.createElement("span");
    avatar.className = "group-avatar";
    avatar.style.background = gradientFor(name);
    avatar.textContent = initialsOf(name);

    const text = document.createElement("span");
    text.className = "group-card-text";
    text.innerHTML =
      `<span class="group-card-name">${escapeHtml(name)}</span>` +
      `<span class="group-card-meta">${escapeHtml(memberText)}</span>`;

    // Compact "who owes who" summary (filled in asynchronously).
    const owes = document.createElement("span");
    owes.className = "group-owes";
    text.appendChild(owes);
    loadGroupOwes(g.id, members, owes);

    const chevron = document.createElement("span");
    chevron.className = "group-chevron";
    chevron.textContent = "›";

    main.appendChild(avatar);
    main.appendChild(text);
    main.appendChild(chevron);
    main.addEventListener("click", () => openGroup(g.id));

    const fav = document.createElement("button");
    fav.className = "group-fav" + (g.favorite ? " is-fav" : "");
    fav.type = "button";
    fav.setAttribute("aria-label", g.favorite ? "Unfavourite group" : "Favourite group");
    fav.setAttribute("aria-pressed", g.favorite ? "true" : "false");
    fav.textContent = g.favorite ? "★" : "☆";
    fav.addEventListener("click", () => {
      fav.classList.remove("just-faved");
      void fav.offsetWidth;
      fav.classList.add("just-faved");
      toggleFavorite(g.id, !g.favorite);
    });

    const del = document.createElement("button");
    del.className = "group-delete";
    del.type = "button";
    del.setAttribute("aria-label", "Delete group");
    del.textContent = "\u00d7";
    del.addEventListener("click", () => deleteGroup(g.id));

    const actions = document.createElement("div");
    actions.className = "group-actions";
    actions.appendChild(fav);
    actions.appendChild(del);

    card.appendChild(main);
    card.appendChild(actions);
    groupListEl.appendChild(card);
  });
}

// ===== Toggle a group's favourite flag =====
async function toggleFavorite(groupId, value) {
  try {
    await setDoc(doc(db, "groups", groupId), { favorite: value }, { merge: true });
  } catch (err) {
    alert("Could not update favourite.\n\n" + err.message);
  }
}

// ===== Who-owes-who summary for a group, shown on the home card =====
// Pure version of the settlement logic so it can run for any group without
// touching the currently-open group's state.
function settlementsFor(members, groupBills) {
  const net = {};
  members.forEach((p) => (net[p] = 0));
  groupBills.forEach((bill) => {
    if (!Array.isArray(bill.splitWith) || bill.splitWith.length === 0) return;
    const share = bill.amount / bill.splitWith.length;
    net[bill.paidBy] = (net[bill.paidBy] || 0) + bill.amount;
    bill.splitWith.forEach((p) => {
      net[p] = (net[p] || 0) - share;
    });
  });

  const EPS = 0.01;
  const debtors = [];
  const creditors = [];
  members.forEach((p) => {
    const bal = Math.round((net[p] || 0) * 100) / 100;
    if (bal < -EPS) debtors.push({ name: p, amount: -bal });
    else if (bal > EPS) creditors.push({ name: p, amount: bal });
  });

  const payments = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const d = debtors[i];
    const c = creditors[j];
    const pay = Math.min(d.amount, c.amount);
    payments.push({ from: d.name, to: c.name, amount: Math.round(pay * 100) / 100 });
    d.amount -= pay;
    c.amount -= pay;
    if (d.amount <= EPS) i++;
    if (c.amount <= EPS) j++;
  }
  return payments;
}

async function loadGroupOwes(groupId, members, el) {
  if (!Array.isArray(members) || members.length < 2) {
    el.innerHTML = '<span class="owes-none">Add members to start</span>';
    return;
  }
  try {
    const snap = await getDocs(collection(db, "groups", groupId, "bills"));
    const groupBills = snap.docs.map((d) => d.data());
    if (groupBills.length === 0) {
      el.innerHTML = '<span class="owes-none">No bills yet</span>';
      return;
    }
    const payments = settlementsFor(members, groupBills);
    if (payments.length === 0) {
      el.innerHTML = '<span class="owes-settled">✓ All settled up</span>';
      return;
    }
    el.innerHTML = "";
    payments.slice(0, 3).forEach((p) => {
      const line = document.createElement("span");
      line.className = "owes-line";
      line.innerHTML =
        `<span class="owes-from">${escapeHtml(p.from)}</span>` +
        '<span class="owes-arrow">→</span>' +
        `<span class="owes-to">${escapeHtml(p.to)}</span>` +
        `<span class="owes-amt">${money(p.amount)}</span>`;
      el.appendChild(line);
    });
    if (payments.length > 3) {
      const more = document.createElement("span");
      more.className = "owes-more";
      more.textContent = `+${payments.length - 3} more`;
      el.appendChild(more);
    }
  } catch (err) {
    el.innerHTML = "";
  }
}

// ===== Simplify a net-balance map into the fewest payments =====
function simplifyNet(members, net) {
  const EPS = 0.01;
  const debtors = [];
  const creditors = [];
  members.forEach((p) => {
    const bal = Math.round((net[p] || 0) * 100) / 100;
    if (bal < -EPS) debtors.push({ name: p, amount: -bal });
    else if (bal > EPS) creditors.push({ name: p, amount: bal });
  });

  const payments = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const d = debtors[i];
    const c = creditors[j];
    const pay = Math.min(d.amount, c.amount);
    payments.push({ from: d.name, to: c.name, amount: Math.round(pay * 100) / 100 });
    d.amount -= pay;
    c.amount -= pay;
    if (d.amount <= EPS) i++;
    if (c.amount <= EPS) j++;
  }
  return payments;
}

// ===== Overall balances across EVERY group (names merged, case-insensitive) =====
async function renderOverallBalances() {
  if (!groups.length) {
    overallBalancesEl.innerHTML = '<p class="empty">No groups yet.</p>';
    return;
  }

  const netByKey = {};   // lowercased name -> net amount
  const displayName = {}; // lowercased name -> first-seen display name

  function add(name, delta) {
    if (name == null) return;
    const key = String(name).trim().toLowerCase();
    if (!key) return;
    netByKey[key] = (netByKey[key] || 0) + delta;
    if (!displayName[key]) displayName[key] = String(name).trim();
  }

  try {
    const billSnaps = await Promise.all(
      groups.map((g) => getDocs(collection(db, "groups", g.id, "bills")))
    );
    billSnaps.forEach((snap) => {
      snap.docs.forEach((d) => {
        const bill = d.data();
        if (!Array.isArray(bill.splitWith) || bill.splitWith.length === 0) return;
        const share = bill.amount / bill.splitWith.length;
        add(bill.paidBy, bill.amount);
        bill.splitWith.forEach((p) => add(p, -share));
      });
    });
  } catch (err) {
    overallBalancesEl.innerHTML = '<p class="empty">Could not load balances.</p>';
    return;
  }

  // Apply overall settlements: `from` paid `to`, so it cancels their debt.
  settlements.forEach((s) => {
    if (!(s.amount > 0)) return;
    add(s.fromName || s.from, s.amount);
    add(s.toName || s.to, -s.amount);
  });

  const keys = Object.keys(netByKey);
  if (keys.length === 0) {
    overallBalancesEl.innerHTML = '<p class="empty">No bills yet.</p>';
    return;
  }

  overallBalancesEl.innerHTML = "";

  // Per-person summary (highest credit first).
  keys.sort((a, b) => (netByKey[b] || 0) - (netByKey[a] || 0));
  const summary = document.createElement("div");
  summary.className = "summary-group";
  keys.forEach((key) => {
    const bal = Math.round((netByKey[key] || 0) * 100) / 100;
    const row = document.createElement("div");
    row.className = "summary-row";

    let statusText;
    let statusClass;
    if (bal > 0.01) {
      statusText = `gets back ${money(bal)}`;
      statusClass = "pos";
    } else if (bal < -0.01) {
      statusText = `owes ${money(-bal)}`;
      statusClass = "neg";
    } else {
      statusText = "settled up";
      statusClass = "zero";
    }
    row.innerHTML =
      `<span class="summary-name">${escapeHtml(displayName[key])}</span>` +
      `<span class="summary-status ${statusClass}">${statusText}</span>`;
    summary.appendChild(row);
  });
  overallBalancesEl.appendChild(summary);

  // Simplified "who pays whom" across everyone.
  const members = keys.map((k) => displayName[k]);
  const netByDisplay = {};
  keys.forEach((k) => (netByDisplay[displayName[k]] = netByKey[k]));
  const payments = simplifyNet(members, netByDisplay);

  if (payments.length === 0) {
    const done = document.createElement("div");
    done.className = "all-settled";
    done.textContent = "Everyone is settled up 🎉";
    overallBalancesEl.appendChild(done);
    return;
  }

  const head = document.createElement("h3");
  head.className = "settle-head";
  head.textContent = "Who pays whom";
  overallBalancesEl.appendChild(head);

  payments.forEach((p) => {
    const row = document.createElement("div");
    row.className = "balance-row";

    const label = document.createElement("span");
    label.className = "balance-text";
    label.textContent = `${p.from} owes ${p.to}`;

    const right = document.createElement("span");
    right.className = "balance-actions";

    const amount = document.createElement("span");
    amount.className = "amount";
    amount.textContent = money(p.amount);

    const settleBtn = document.createElement("button");
    settleBtn.className = "settle-btn";
    settleBtn.type = "button";
    settleBtn.textContent = "Settle";
    settleBtn.addEventListener("click", () =>
      overallSettleDebt(p.from, p.to, p.amount)
    );

    right.appendChild(amount);
    right.appendChild(settleBtn);
    row.appendChild(label);
    row.appendChild(right);
    overallBalancesEl.appendChild(row);
  });
}

// ===== Record an overall (cross-group) settlement =====
async function overallSettleDebt(fromName, toName, amount) {
  if (!confirm(`Mark ${fromName} \u2192 ${toName} ${money(amount)} as settled?`)) return;
  try {
    await addDoc(settlementsRef, {
      from: String(fromName).trim().toLowerCase(),
      to: String(toName).trim().toLowerCase(),
      fromName: String(fromName).trim(),
      toName: String(toName).trim(),
      amount,
      createdAt: serverTimestamp(),
    });
    // Overall balances refresh automatically via the settlements listener.
  } catch (err) {
    alert("Could not record the settlement.\n\n" + err.message);
  }
}

// ===== Create a new group =====
createGroupBtn.addEventListener("click", () => {
  createGroupForm.classList.remove("hidden");
  newGroupNameInput.value = "";
  newGroupNameInput.focus();
});

cancelGroupBtn.addEventListener("click", () => {
  createGroupForm.classList.add("hidden");
});

createGroupForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const trimmed = newGroupNameInput.value.trim();
  if (!trimmed) {
    alert("Please enter a group name.");
    return;
  }
  try {
    const ref = await addDoc(groupsRef, {
      name: trimmed,
      people: [],
      createdAt: serverTimestamp(),
    });
    createGroupForm.classList.add("hidden");
    toast("Group created");
    openGroup(ref.id); // jumps into the setup flow for the new group
  } catch (err) {
    alert("Could not create group.\n\n" + err.message);
  }
});

// ===== Delete a group (and all its bills) =====
async function deleteGroup(groupId) {
  if (!requireDeletePassword()) return;
  if (!confirm("Delete this group and all of its bills?")) return;
  try {
    const bRef = collection(db, "groups", groupId, "bills");
    const snap = await getDocs(bRef);
    await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)));
    await deleteDoc(doc(db, "groups", groupId));
  } catch (err) {
    alert("Could not delete the group.\n\n" + err.message);
  }
}

// ===== Open a group: subscribe to its data and show the right screen =====
function openGroup(groupId) {
  if (unsubGroup) unsubGroup();
  if (unsubBills) unsubBills();

  currentGroupId = groupId;
  roomRef = doc(db, "groups", groupId);
  billsRef = collection(db, "groups", groupId, "bills");

  unsubGroup = onSnapshot(roomRef, (snap) => {
    const data = snap.data();
    if (!data) {
      goHome(); // group was deleted elsewhere
      return;
    }
    people = Array.isArray(data.people) ? data.people : [];
    groupTitleEl.textContent = data.name || "Group";

    if (people.length >= 2) {
      showScreen("main");
      renderPeopleInputs();
      render();
    } else {
      buildMemberInputs(people);
      showScreen("setup");
    }
  });

  unsubBills = onSnapshot(
    query(billsRef, orderBy("createdAt", "asc")),
    (snap) => {
      bills = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      render();
    }
  );
}

// ===== Back to the groups home screen =====
function goHome() {
  if (unsubGroup) unsubGroup();
  if (unsubBills) unsubBills();
  unsubGroup = null;
  unsubBills = null;
  currentGroupId = null;
  roomRef = null;
  billsRef = null;
  people = [];
  bills = [];
  showScreen("home");
  // Refresh the home cards so each group's owe-summary reflects latest bills.
  renderGroupList();
  renderOverallBalances();
}

document.querySelectorAll("[data-back]").forEach((btn) => {
  btn.addEventListener("click", goHome);
});

// ===== Setup: name the members (2 or more) =====
const MEMBER_PLACEHOLDERS = ["e.g. Alex", "e.g. Sam", "e.g. Jordan", "e.g. Taylor"];

// Collect every unique person name across all groups (first-seen casing kept).
function allKnownPeople() {
  const seen = new Map(); // lowercase -> display name
  groups.forEach((g) => {
    (g.people || []).forEach((name) => {
      const key = String(name).trim().toLowerCase();
      if (key && !seen.has(key)) seen.set(key, String(name).trim());
    });
  });
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

// Names already typed into the OTHER member rows of the current form.
function namesUsedInForm(exceptInput) {
  const used = new Set();
  memberInputs.querySelectorAll(".member-name").forEach((i) => {
    if (i !== exceptInput) {
      const v = i.value.trim().toLowerCase();
      if (v) used.add(v);
    }
  });
  return used;
}

function addMemberRow(value = "") {
  const row = document.createElement("div");
  row.className = "member-row";

  const field = document.createElement("div");
  field.className = "member-field";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "member-name";
  input.autocomplete = "off";
  input.value = value;
  input.placeholder =
    MEMBER_PLACEHOLDERS[memberInputs.children.length] || "Name";

  const list = document.createElement("div");
  list.className = "member-suggestions hidden";

  function closeList() {
    list.classList.add("hidden");
    list.innerHTML = "";
  }

  function openList() {
    const typed = input.value.trim().toLowerCase();
    const used = namesUsedInForm(input);
    const matches = allKnownPeople().filter((name) => {
      const key = name.toLowerCase();
      if (used.has(key)) return false;          // already added elsewhere
      if (key === typed) return false;          // exact match, nothing to pick
      return typed === "" ? true : key.includes(typed);
    });
    list.innerHTML = "";
    if (matches.length === 0) {
      closeList();
      return;
    }
    matches.slice(0, 6).forEach((name) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "member-suggestion";
      item.textContent = name;
      item.addEventListener("mousedown", (e) => {
        e.preventDefault(); // keep focus / avoid blur before click
        input.value = name;
        closeList();
        input.focus();
      });
      list.appendChild(item);
    });
    list.classList.remove("hidden");
  }

  input.addEventListener("input", openList);
  input.addEventListener("focus", openList);
  input.addEventListener("blur", () => setTimeout(closeList, 120));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeList();
  });

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "member-remove";
  remove.setAttribute("aria-label", "Remove person");
  remove.textContent = "\u00d7";
  remove.addEventListener("click", () => {
    row.remove();
    updateRemoveButtons();
  });

  field.appendChild(input);
  field.appendChild(list);
  row.appendChild(field);
  row.appendChild(remove);
  memberInputs.appendChild(row);
  updateRemoveButtons();
}

// Keep at least 2 rows; disable remove buttons when only 2 remain.
function updateRemoveButtons() {
  const removeBtns = memberInputs.querySelectorAll(".member-remove");
  const disable = removeBtns.length <= 2;
  removeBtns.forEach((b) => (b.disabled = disable));
}

function buildMemberInputs(existing = []) {
  memberInputs.innerHTML = "";
  const start = existing.length >= 2 ? existing : [...existing, "", ""].slice(0, 2);
  start.forEach((name) => addMemberRow(name));
}

addMemberBtn.addEventListener("click", () => addMemberRow());

setupForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!roomRef) return;

  const names = Array.from(memberInputs.querySelectorAll(".member-name"))
    .map((i) => i.value.trim())
    .filter((n) => n !== "");

  if (names.length < 2) {
    alert("Please enter at least 2 names.");
    return;
  }
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) {
    alert("Please use different names for each person.");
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
    toast("Bill added");
    // List/balances refresh automatically via the onSnapshot listener.
  } catch (err) {
    alert("Could not save the bill.\n\n" + err.message);
  }
});

// ===== Delete a bill =====
async function deleteBill(id) {
  if (!requireDeletePassword()) return;
  try {
    await deleteDoc(doc(billsRef, id));
  } catch (err) {
    alert("Could not delete the bill.\n\n" + err.message);
  }
}

// ===== Reset everything (delete all bills) =====
resetBtn.addEventListener("click", async () => {
  if (bills.length && !requireDeletePassword()) return;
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

    const label = document.createElement("span");
    label.textContent = `${p.from} owes ${p.to}`;

    const right = document.createElement("span");
    right.className = "balance-actions";

    const amount = document.createElement("span");
    amount.className = "amount";
    amount.textContent = money(p.amount);

    const settleBtn = document.createElement("button");
    settleBtn.className = "settle-btn";
    settleBtn.type = "button";
    settleBtn.textContent = "Settle";
    settleBtn.addEventListener("click", () =>
      settleDebt(p.from, p.to, p.amount)
    );

    right.appendChild(amount);
    right.appendChild(settleBtn);
    row.appendChild(label);
    row.appendChild(right);
    balancesEl.appendChild(row);
  });
}

// ===== Record a settlement (offsets a debt) =====
async function settleDebt(from, to, amount) {
  if (!confirm(`Mark ${from} \u2192 ${to} ${money(amount)} as settled?`)) return;
  try {
    await addDoc(billsRef, {
      description: `Settlement: ${from} \u2192 ${to}`,
      amount,
      paidBy: from,
      splitWith: [to],
      settlement: true,
      createdAt: serverTimestamp(),
    });
    // Balances refresh automatically via the onSnapshot listener.
  } catch (err) {
    alert("Could not record the settlement.\n\n" + err.message);
  }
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
    const meta = bill.settlement
      ? `${escapeHtml(bill.paidBy)} paid ${escapeHtml(bill.splitWith[0])} · settlement`
      : `${escapeHtml(bill.paidBy)} paid · split ${bill.splitWith.length}-way (${bill.splitWith
          .map(escapeHtml)
          .join(", ")})`;
    info.innerHTML =
      `<span class="bill-desc">${escapeHtml(bill.description)}</span>` +
      `<span class="bill-meta">${meta}</span>`;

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

// ===== Helpers: group avatar look ===== 
function initialsOf(name) {
  const words = String(name).trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

function gradientFor(name) {
  let hash = 0;
  const str = String(name);
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  const h1 = Math.abs(hash) % 360;
  const h2 = (h1 + 40) % 360;
  return `linear-gradient(135deg, hsl(${h1}, 70%, 55%), hsl(${h2}, 75%, 45%))`;
}
