import { $ } from "./dom.js";
import { fmtDate, money, parseDate } from "./utils.js";

const START_YEAR = 2026;
const PAGE_SIZE = 500;

export function calculateOverdueMemberships(rates, memberships, today) {
  const ratesByYear = new Map(rates.map((row) => [Number(row.year), Number(row.amount)]));
  const membershipsByMonth = new Map(memberships.map((row) => [row.period_month, row]));
  const rows = [];
  const missingYears = new Set();
  let totalCents = 0;
  const end = new Date(today.getFullYear(), today.getMonth(), 1);

  for (let year = START_YEAR; year <= end.getFullYear(); year++) {
    for (let month = 0; month < 12; month++) {
      const date = new Date(year, month, 1);
      if (date >= end) break;
      const period = fmtDate(date);
      const saved = membershipsByMonth.get(period);
      if (!ratesByYear.has(year) && !saved) {
        missingYears.add(year);
        continue;
      }
      const expectedCents = Math.round(Number(ratesByYear.get(year) ?? saved.expected_amount) * 100);
      const receivedCents = Math.round(Number(saved?.received_amount ?? 0) * 100);
      const balanceCents = Math.max(0, expectedCents - receivedCents);
      if (!balanceCents) continue;
      rows.push({ period, expected: expectedCents / 100, received: receivedCents / 100, balance: balanceCents / 100 });
      totalCents += balanceCents;
    }
  }
  return { rows, total: totalCents / 100, missingYears: [...missingYears] };
}

async function fetchAll(makeQuery) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await makeQuery().range(offset, offset + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    if (!Array.isArray(data)) throw new Error("Resposta inesperada ao consultar mensalidades.");
    rows.push(...data);
    if (data.length < PAGE_SIZE) return rows;
  }
}

function renderOverdueMemberships(result) {
  const body = $("overdue-memberships-list");
  body.replaceChildren();
  for (const item of result.rows) {
    const row = document.createElement("tr");
    const month = parseDate(item.period).toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
    for (const value of [month, money(item.expected), money(item.received), money(item.balance)]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    body.append(row);
  }
  $("overdue-memberships-total").textContent = `Total em atraso: ${money(result.total)}`;
}

export function setupOverdueMemberships() {
  $("overdue-memberships-close").onclick = () => $("overdue-memberships-dialog").close();
}

export async function checkOverdueMemberships(db, userId, familyId, isCurrent) {
  if (familyId == null) return;
  const notice = $("overdue-memberships-notice");
  const warn = (message) => { notice.textContent = [notice.textContent, message].filter(Boolean).join(" "); };
  const key = `overdue-memberships-last-shown:${userId}`;
  let storageAvailable = true;
  const readLastShown = () => {
    if (!storageAvailable) return null;
    try {
      return localStorage.getItem(key);
    } catch (error) {
      storageAvailable = false;
      warn("Não foi possível acessar o armazenamento do navegador; o aviso pode reaparecer no mesmo dia.");
      console.error("Falha ao acessar o armazenamento do aviso de mensalidades:", error);
      return null;
    }
  };
  if (readLastShown() === fmtDate(new Date())) return;

  let interacted = false;
  const markInteraction = () => { interacted = true; };
  document.addEventListener("pointerdown", markInteraction, true);
  document.addEventListener("keydown", markInteraction, true);
  const today = new Date();
  const monthStart = fmtDate(new Date(today.getFullYear(), today.getMonth(), 1));
  try {
    const [rates, memberships] = await Promise.all([
      fetchAll(() => db.from("finance_membership_rates").select("year, amount")
        .gte("year", START_YEAR).lte("year", today.getFullYear()).order("year")),
      fetchAll(() => db.from("finance_memberships").select("period_month, expected_amount, received_amount")
        .eq("family_id", familyId).gte("period_month", `${START_YEAR}-01-01`)
        .lt("period_month", monthStart).order("period_month")),
    ]);
    if (!isCurrent() || fmtDate(new Date()).slice(0, 7) !== monthStart.slice(0, 7)) return;
    const result = calculateOverdueMemberships(rates, memberships, today);
    const incompleteMessage = result.missingYears.length
      ? `Não foi possível avaliar todos os meses de ${result.missingYears.join(", ")}: falta o valor anual da mensalidade.`
      : "";
    if (result.missingYears.length) {
      warn(incompleteMessage);
    }
    if (!result.rows.length || interacted || document.querySelector("dialog[open]")) return;
    if (readLastShown() === fmtDate(new Date())) return;
    renderOverdueMemberships(result);
    $("overdue-memberships-incomplete").textContent = incompleteMessage;
    $("overdue-memberships-dialog").showModal();
    if (storageAvailable) {
      try {
        localStorage.setItem(key, fmtDate(new Date()));
      } catch (error) {
        warn("Não foi possível salvar o aviso no navegador; ele pode reaparecer no mesmo dia.");
        console.error("Falha ao salvar o aviso de mensalidades:", error);
      }
    }
  } catch (error) {
    if (isCurrent()) {
      warn("Não foi possível verificar as mensalidades em atraso. Tente novamente ao recarregar a página.");
      console.error("Falha ao verificar mensalidades em atraso:", error);
    }
  } finally {
    document.removeEventListener("pointerdown", markInteraction, true);
    document.removeEventListener("keydown", markInteraction, true);
  }
}
