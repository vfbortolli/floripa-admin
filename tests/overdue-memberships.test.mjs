import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { calculateOverdueMemberships, checkOverdueMemberships } from "../app/modules/overdue-memberships.js";

const RealDate = globalThis.Date;
const originalConsoleError = console.error;
afterEach(() => {
  globalThis.Date = RealDate;
  console.error = originalConsoleError;
  delete globalThis.document;
  delete globalThis.localStorage;
});

function useDate(iso) {
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [iso])); }
  };
}

function setupBrowser() {
  const elements = new Map();
  const listeners = new Map();
  const makeElement = () => ({
    textContent: "", children: [], open: false,
    append(child) { this.children.push(child); },
    replaceChildren() { this.children = []; },
    showModal() { this.open = true; },
    close() { this.open = false; },
  });
  globalThis.document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
    createElement: makeElement,
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type, handler) { if (listeners.get(type) === handler) listeners.delete(type); },
    querySelector() { return [...elements.values()].some((element) => element.open) ? {} : null; },
  };
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  return {
    get: (id) => document.getElementById(id),
    interact: () => listeners.get("pointerdown")?.(),
    storage,
    listeners,
  };
}

function makeDb({ rates = [], memberships = [], error = null, wait = Promise.resolve() } = {}) {
  return {
    from(table) {
      let data = table === "finance_membership_rates" ? rates : memberships;
      const query = {
        select() { return this; },
        eq(field, value) { data = data.filter((row) => row[field] === value); return this; },
        gte(field, value) { data = data.filter((row) => row[field] >= value); return this; },
        lte(field, value) { data = data.filter((row) => row[field] <= value); return this; },
        lt(field, value) { data = data.filter((row) => row[field] < value); return this; },
        order(field) { data = [...data].sort((a, b) => a[field] < b[field] ? -1 : a[field] > b[field] ? 1 : 0); return this; },
        async range(start, end) { await wait; return { data: error ? null : data.slice(start, end + 1), error }; },
      };
      return query;
    },
  };
}

test("calcula somente meses fechados desde 2026 e pagamentos parciais", () => {
  const result = calculateOverdueMemberships(
    [{ year: 2026, amount: 300 }, { year: 2027, amount: 250 }],
    [
      { period_month: "2026-01-01", expected_amount: 999, received_amount: 300 },
      { period_month: "2026-02-01", expected_amount: 999, received_amount: 100.25 },
      { period_month: "2027-01-01", expected_amount: 250, received_amount: 0 },
    ],
    new Date(2027, 0, 15),
  );
  assert.equal(result.rows.length, 11);
  assert.deepEqual(result.rows[0], { period: "2026-02-01", expected: 300, received: 100.25, balance: 199.75 });
  assert.equal(result.total, 3199.75);
  assert.deepEqual(result.missingYears, []);
  assert.deepEqual(calculateOverdueMemberships([], [], new Date(2026, 0, 1)).rows, []);
});

test("usa previsto individual sem tarifa e informa meses que não podem ser avaliados", () => {
  const result = calculateOverdueMemberships([], [
    { period_month: "2026-01-01", expected_amount: 100, received_amount: 20 },
    { period_month: "2026-02-01", expected_amount: 100, received_amount: 120 },
  ], new Date(2026, 3, 10));
  assert.deepEqual(result.rows, [{ period: "2026-01-01", expected: 100, received: 20, balance: 80 }]);
  assert.deepEqual(result.missingYears, [2026]);
});

test("mostra uma vez por dia e por usuário, filtrando a família", async () => {
  useDate("2026-03-15T12:00:00");
  const browser = setupBrowser();
  const db = makeDb({
    rates: [{ year: 2026, amount: 300 }],
    memberships: [
      { family_id: 1, period_month: "2026-01-01", received_amount: 300 },
      { family_id: 2, period_month: "2026-02-01", received_amount: 300 },
    ],
  });
  await checkOverdueMemberships(db, "user-1", 1, () => true);
  assert.equal(browser.get("overdue-memberships-dialog").open, true);
  assert.equal(browser.get("overdue-memberships-list").children.length, 1);
  assert.match(browser.get("overdue-memberships-total").textContent, /300,00/);
  assert.equal(browser.storage.get("overdue-memberships-last-shown:user-1"), "2026-03-15");
  browser.get("overdue-memberships-dialog").close();
  await checkOverdueMemberships(db, "user-1", 1, () => true);
  assert.equal(browser.get("overdue-memberships-dialog").open, false);
  await checkOverdueMemberships(db, "user-2", 1, () => true);
  assert.equal(browser.get("overdue-memberships-dialog").open, true);
  browser.get("overdue-memberships-dialog").close();
  useDate("2026-03-16T12:00:00");
  await checkOverdueMemberships(db, "user-1", 1, () => true);
  assert.equal(browser.get("overdue-memberships-dialog").open, true);
});

test("não marca exibição sem família ou sem dívida e informa erro de consulta", async () => {
  useDate("2026-02-10T12:00:00");
  const browser = setupBrowser();
  console.error = () => {};
  await checkOverdueMemberships(makeDb(), "user", null, () => true);
  await checkOverdueMemberships(makeDb({ rates: [{ year: 2026, amount: 0 }] }), "user", 1, () => true);
  assert.equal(browser.storage.size, 0);
  await checkOverdueMemberships(makeDb({ error: { message: "erro" } }), "user", 1, () => true);
  assert.match(browser.get("overdue-memberships-notice").textContent, /Não foi possível verificar/);
  assert.equal(browser.storage.size, 0);
});

test("não interrompe interação nem exibe resultado de sessão antiga", async () => {
  useDate("2026-02-10T12:00:00");
  const browser = setupBrowser();
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  const db = makeDb({ rates: [{ year: 2026, amount: 300 }], wait });
  const pending = checkOverdueMemberships(db, "user", 1, () => true);
  browser.interact();
  release();
  await pending;
  assert.equal(browser.get("overdue-memberships-dialog").open, false);
  assert.equal(browser.storage.size, 0);
  await checkOverdueMemberships(db, "user", 1, () => false);
  assert.equal(browser.get("overdue-memberships-dialog").open, false);
  assert.equal(browser.listeners.size, 0);
});

test("avisa quando dados são incompletos ou armazenamento está indisponível", async () => {
  useDate("2026-03-10T12:00:00");
  const browser = setupBrowser();
  console.error = () => {};
  globalThis.localStorage.getItem = () => { throw new Error("blocked"); };
  const db = makeDb({ memberships: [
    { family_id: 1, period_month: "2026-01-01", expected_amount: 100, received_amount: 0 },
  ] });
  await checkOverdueMemberships(db, "user", 1, () => true);
  assert.equal(browser.get("overdue-memberships-dialog").open, true);
  assert.match(browser.get("overdue-memberships-incomplete").textContent, /falta o valor anual/);
  assert.match(browser.get("overdue-memberships-notice").textContent, /armazenamento/);
  assert.match(browser.get("overdue-memberships-notice").textContent, /falta o valor anual/);
});

test("nova dívida pode aparecer no mesmo dia quando antes não havia atraso", async () => {
  useDate("2026-02-10T12:00:00");
  const browser = setupBrowser();
  await checkOverdueMemberships(makeDb({ rates: [{ year: 2026, amount: 0 }] }), "user", 1, () => true);
  assert.equal(browser.storage.size, 0);
  await checkOverdueMemberships(makeDb({ rates: [{ year: 2026, amount: 300 }] }), "user", 1, () => true);
  assert.equal(browser.get("overdue-memberships-dialog").open, true);
});

test("não perde mensalidades quando a consulta ocupa várias páginas", async () => {
  useDate("2070-02-10T12:00:00");
  const browser = setupBrowser();
  const rates = [];
  const memberships = [];
  for (let year = 2026; year <= 2070; year++) {
    rates.push({ year, amount: 300 });
    for (let month = 1; month <= 12; month++) {
      memberships.push({
        family_id: 1, period_month: `${year}-${String(month).padStart(2, "0")}-01`,
        expected_amount: 300, received_amount: 300,
      });
    }
  }
  memberships.find((row) => row.period_month === "2070-01-01").received_amount = 0;
  await checkOverdueMemberships(makeDb({ rates, memberships }), "user", 1, () => true);
  assert.equal(browser.get("overdue-memberships-list").children.length, 1);
  assert.match(browser.get("overdue-memberships-total").textContent, /300,00/);
});

test("informa falha ao salvar o limite diário sem impedir o aviso", async () => {
  useDate("2026-02-10T12:00:00");
  const browser = setupBrowser();
  console.error = () => {};
  globalThis.localStorage.setItem = () => { throw new Error("blocked"); };
  await checkOverdueMemberships(makeDb({ rates: [{ year: 2026, amount: 300 }] }), "user", 1, () => true);
  assert.equal(browser.get("overdue-memberships-dialog").open, true);
  assert.match(browser.get("overdue-memberships-notice").textContent, /Não foi possível salvar/);
  assert.equal(browser.storage.size, 0);
});
