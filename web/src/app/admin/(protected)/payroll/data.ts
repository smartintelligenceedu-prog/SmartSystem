import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { t } from "@/lib/i18n";

export interface PayeeSettlementRow {
  id: string;
  payee_type: "analyst" | "introducer";
  name: string;
  period_start: string;
  period_end: string;
  gross_amount: number;
  href: string;
  bank_name: string | null;
  bank_account_name: string | null;
  bank_account_no: string | null;
}

// One row per analyst/introducer per settlement run — not one row per run —
// so back office sees exactly who was paid and can search by name directly
// from the settlement-history list, without drilling into a period first.
// Someone with no commission in a given run simply has no row (payslip/
// statement rows only ever get created for payees present in that run's
// approved commission records — see runMonthlyPayout below).
export async function listPayeeSettlementRows(): Promise<PayeeSettlementRow[]> {
  const admin = createAdminClient();
  const [{ data: payslips }, { data: statements }] = await Promise.all([
    admin.from("analyst_payslips").select("id, payout_run_id, analyst_id, gross_amount, period_start, period_end"),
    admin.from("introducer_commission_statements").select("id, payout_run_id, introducer_id, gross_amount, period_start, period_end"),
  ]);
  if ((!payslips || payslips.length === 0) && (!statements || statements.length === 0)) return [];

  // Fallback only for pre-migration-076 rows whose own period_start/end
  // somehow never got backfilled — every row created by runMonthlyPayout()
  // since then carries its own accurate (single-month) period.
  const runIds = [
    ...new Set([
      ...(payslips ?? []).filter((p) => !p.period_start).map((p) => p.payout_run_id),
      ...(statements ?? []).filter((s) => !s.period_start).map((s) => s.payout_run_id),
    ]),
  ];
  const { data: runs } =
    runIds.length > 0 ? await admin.from("commission_payout_runs").select("id, period_start, period_end").in("id", runIds) : { data: [] };
  const runById = new Map((runs ?? []).map((r) => [r.id, r]));

  const analystIds = [...new Set((payslips ?? []).map((p) => p.analyst_id))];
  const introducerIds = [...new Set((statements ?? []).map((s) => s.introducer_id))];
  const [{ data: analysts }, { data: introducers }] = await Promise.all([
    analystIds.length > 0
      ? admin.from("analysts").select("id, party_id, bank_name, bank_account_name, bank_account_no").in("id", analystIds)
      : Promise.resolve({ data: [] }),
    introducerIds.length > 0
      ? admin.from("introducers").select("id, party_id, bank_name, bank_account_name, bank_account_no").in("id", introducerIds)
      : Promise.resolve({ data: [] }),
  ]);
  const partyIds = [...new Set([...(analysts ?? []).map((a) => a.party_id), ...(introducers ?? []).map((i) => i.party_id)])];
  const { data: identities } =
    partyIds.length > 0 ? await admin.from("individuals").select("party_id, full_name").in("party_id", partyIds) : { data: [] };
  const nameByParty = new Map((identities ?? []).map((i) => [i.party_id, i.full_name]));
  const analystById = new Map((analysts ?? []).map((a) => [a.id, a]));
  const introducerById = new Map((introducers ?? []).map((i) => [i.id, i]));

  // A payee can have more than one payslip/statement for the exact same
  // month when two separate payout runs both happened to sweep some of that
  // month's commission (e.g. a tidy month-end run, then a later catch-up run
  // for stragglers approved afterward) — merged into one row here (summed
  // amount, first id's href) so back office sees one clean line per payee
  // per month instead of two, which was confusing on its own even after
  // migration 076 fixed the "one payslip spanning two months" problem.
  const analystGroups = new Map<string, { ids: string[]; gross_amount: number; period_start: string; period_end: string }>();
  for (const p of payslips ?? []) {
    const run = runById.get(p.payout_run_id);
    const periodStart = p.period_start ?? run?.period_start ?? "";
    const periodEnd = p.period_end ?? run?.period_end ?? "";
    const key = `${p.analyst_id}:${periodStart}:${periodEnd}`;
    const existing = analystGroups.get(key);
    if (existing) {
      existing.ids.push(p.id);
      existing.gross_amount += Number(p.gross_amount);
    } else {
      analystGroups.set(key, { ids: [p.id], gross_amount: Number(p.gross_amount), period_start: periodStart, period_end: periodEnd });
    }
  }
  const introducerGroups = new Map<string, { ids: string[]; gross_amount: number; period_start: string; period_end: string }>();
  for (const s of statements ?? []) {
    const run = runById.get(s.payout_run_id);
    const periodStart = s.period_start ?? run?.period_start ?? "";
    const periodEnd = s.period_end ?? run?.period_end ?? "";
    const key = `${s.introducer_id}:${periodStart}:${periodEnd}`;
    const existing = introducerGroups.get(key);
    if (existing) {
      existing.ids.push(s.id);
      existing.gross_amount += Number(s.gross_amount);
    } else {
      introducerGroups.set(key, { ids: [s.id], gross_amount: Number(s.gross_amount), period_start: periodStart, period_end: periodEnd });
    }
  }

  const analystRows: PayeeSettlementRow[] = [...analystGroups.entries()].map(([key, group]) => {
    const analystId = key.split(":")[0];
    const analyst = analystById.get(analystId);
    return {
      id: group.ids[0],
      payee_type: "analyst",
      name: nameByParty.get(analyst?.party_id ?? "") ?? "—",
      period_start: group.period_start,
      period_end: group.period_end,
      gross_amount: group.gross_amount,
      href: `/admin/payroll/payslip/${group.ids[0]}`,
      bank_name: analyst?.bank_name ?? null,
      bank_account_name: analyst?.bank_account_name ?? null,
      bank_account_no: analyst?.bank_account_no ?? null,
    };
  });
  const introducerRows: PayeeSettlementRow[] = [...introducerGroups.entries()].map(([key, group]) => {
    const introducerId = key.split(":")[0];
    const introducer = introducerById.get(introducerId);
    return {
      id: group.ids[0],
      payee_type: "introducer",
      name: nameByParty.get(introducer?.party_id ?? "") ?? "—",
      period_start: group.period_start,
      period_end: group.period_end,
      gross_amount: group.gross_amount,
      href: `/admin/payroll/statement/${group.ids[0]}`,
      bank_name: introducer?.bank_name ?? null,
      bank_account_name: introducer?.bank_account_name ?? null,
      bank_account_no: introducer?.bank_account_no ?? null,
    };
  });

  return [...analystRows, ...introducerRows].sort(
    (a, b) => b.period_start.localeCompare(a.period_start) || a.name.localeCompare(b.name)
  );
}

export interface CommissionLineItem {
  commission_record_id: string;
  trigger_type: string;
  commission_amount: number;
  calculated_at: string;
  description: string;
}

// Resolves commission_records' polymorphic source_transaction_type/id into a
// human-readable "which child / which institution / who was recruited" line
// for the payslip/statement drill-down — this is the "贡献明细穿透" the CTO
// asked for, so a payee can see exactly why each line item was earned.
//
// Keyed by `${trigger_type}:${source_transaction_type}:${source_transaction_id}`,
// not just the transaction key alone — a report_override commission (paid to
// the leader) and the downline's own personal_sale commission can point at
// the SAME order_item, and need different descriptions (the override must
// name the downline agent; the personal_sale doesn't need to name yourself).
async function describeSourceTransactions(
  admin: ReturnType<typeof createAdminClient>,
  records: { trigger_type: string; source_transaction_type: string; source_transaction_id: string }[],
  // The payslip's own payee — every record here already belongs to them
  // (getAnalystPayslipDetail scopes the query by analyst_id), so this is
  // passed once rather than per-record. Undefined for introducer statements,
  // which never have recruitment rows to begin with.
  payeeAnalystId?: string
): Promise<Map<string, string>> {
  const orderItemIds = records.filter((r) => r.source_transaction_type === "order_item").map((r) => r.source_transaction_id);
  const orderIds = records.filter((r) => r.source_transaction_type === "order").map((r) => r.source_transaction_id);

  const descByKey = new Map<string, string>();

  if (orderItemIds.length > 0) {
    const { data: items } = await admin
      .from("order_items")
      .select("id, description, customer_id, order_id, analyst_id")
      .in("id", orderItemIds);
    const customerIds = [...new Set((items ?? []).map((i) => i.customer_id).filter((id): id is string => !!id))];
    const itemOrderIds = [...new Set((items ?? []).map((i) => i.order_id))];
    const itemAnalystIds = [...new Set((items ?? []).map((i) => i.analyst_id).filter((id): id is string => !!id))];

    const [{ data: customers }, { data: orders }, { data: itemAnalysts }] = await Promise.all([
      customerIds.length > 0 ? admin.from("customers").select("id, party_id").in("id", customerIds) : Promise.resolve({ data: [] }),
      itemOrderIds.length > 0 ? admin.from("orders").select("id, institution_party_id").in("id", itemOrderIds) : Promise.resolve({ data: [] }),
      itemAnalystIds.length > 0 ? admin.from("analysts").select("id, party_id").in("id", itemAnalystIds) : Promise.resolve({ data: [] }),
    ]);
    const customerPartyById = new Map((customers ?? []).map((c) => [c.id, c.party_id]));
    const institutionPartyByOrder = new Map((orders ?? []).map((o) => [o.id, o.institution_party_id]));
    const partyByItemAnalyst = new Map((itemAnalysts ?? []).map((a) => [a.id, a.party_id]));

    const partyIds = [
      ...new Set(
        [...customerPartyById.values(), ...institutionPartyByOrder.values(), ...partyByItemAnalyst.values()].filter(
          (id): id is string => !!id
        )
      ),
    ];
    const [{ data: individuals }, { data: orgs }] =
      partyIds.length > 0
        ? await Promise.all([
            admin.from("individuals").select("party_id, full_name").in("party_id", partyIds),
            admin.from("organizations").select("party_id, legal_name").in("party_id", partyIds),
          ])
        : [{ data: [] }, { data: [] }];
    const nameByParty = new Map<string, string>();
    for (const i of individuals ?? []) nameByParty.set(i.party_id, i.full_name);
    for (const o of orgs ?? []) nameByParty.set(o.party_id, o.legal_name);

    const overrideSourcePrefix = await t("payroll.line_item.override_source_prefix");
    const itemById = new Map((items ?? []).map((i) => [i.id, i]));
    for (const r of records) {
      if (r.source_transaction_type !== "order_item") continue;
      const item = itemById.get(r.source_transaction_id);
      if (!item) continue;
      const customerParty = item.customer_id ? customerPartyById.get(item.customer_id) : null;
      const institutionParty = institutionPartyByOrder.get(item.order_id);
      const who = (customerParty && nameByParty.get(customerParty)) ?? (institutionParty && nameByParty.get(institutionParty)) ?? null;
      // Skip the "who - " prefix when the item's own free-typed description
      // already names them (common on institutional bulk orders, where
      // whoever created the line just typed the institution's name into the
      // description) — otherwise it shows up twice, e.g. "Acme - Acme Oct
      // Invoice".
      const alreadyNamed = who && item.description && item.description.includes(who);
      let label = who && !alreadyNamed ? `${who} - ${item.description ?? "—"}` : (item.description ?? "—");
      // Only report_override needs the source agent called out — it's the
      // one trigger_type on this payslip where the performer is usually a
      // DIFFERENT person than the payee (the leader) — except a PIC
      // campaign's own report_override, which can be earned from the PIC's
      // own work (migration 078), so skip naming them when they're also
      // this payslip's own payee.
      if (r.trigger_type === "report_override" && item.analyst_id && item.analyst_id !== payeeAnalystId) {
        const agentParty = partyByItemAnalyst.get(item.analyst_id);
        const agentName = agentParty ? nameByParty.get(agentParty) : null;
        if (agentName) label = `${overrideSourcePrefix}${agentName} · ${label}`;
      }
      descByKey.set(`${r.trigger_type}:order_item:${item.id}`, label);
    }
  }

  if (orderIds.length > 0) {
    const { data: regOrders } = await admin.from("registration_orders").select("order_id, party_id, sponsor_id").in("order_id", orderIds);
    // The new recruit's own direct (level-1) sponsor, when that's someone
    // other than this payslip's payee — a level-2/3 recruitment bonus
    // otherwise names the recruit but never says WHOSE downline actually
    // did the recruiting (see the matching field on commission/data.ts's
    // CommissionSource, same underlying gap the CTO flagged there).
    const directSponsorIds = [
      ...new Set((regOrders ?? []).filter((r) => r.sponsor_id && r.sponsor_id !== payeeAnalystId).map((r) => r.sponsor_id as string)),
    ];
    const [{ data: sponsorAnalysts }] = await Promise.all([
      directSponsorIds.length > 0 ? admin.from("analysts").select("id, party_id").in("id", directSponsorIds) : Promise.resolve({ data: [] }),
    ]);
    const sponsorPartyByAnalyst = new Map((sponsorAnalysts ?? []).map((a) => [a.id, a.party_id]));

    const partyIds = [
      ...new Set([...(regOrders ?? []).map((r) => r.party_id), ...sponsorPartyByAnalyst.values()]),
    ];
    const { data: individuals } =
      partyIds.length > 0 ? await admin.from("individuals").select("party_id, full_name").in("party_id", partyIds) : { data: [] };
    const nameByParty = new Map((individuals ?? []).map((i) => [i.party_id, i.full_name]));

    const recruitedPrefix = await t("payroll.line_item.recruited_prefix");
    const recruitedSuffix = await t("payroll.line_item.recruited_suffix");
    const directSponsorPrefix = await t("payroll.line_item.direct_sponsor_prefix");
    for (const regOrder of regOrders ?? []) {
      const name = nameByParty.get(regOrder.party_id) ?? "—";
      let label = `${recruitedPrefix} ${name} ${recruitedSuffix}`;
      if (regOrder.sponsor_id && regOrder.sponsor_id !== payeeAnalystId) {
        const sponsorParty = sponsorPartyByAnalyst.get(regOrder.sponsor_id);
        const sponsorName = sponsorParty ? nameByParty.get(sponsorParty) : null;
        if (sponsorName) label = `${label} · ${directSponsorPrefix}${sponsorName}`;
      }
      descByKey.set(`recruitment:order:${regOrder.order_id}`, label);
    }

    // Non-registration orders reaching here are migration-024 one-time
    // introducer referral fees (source_transaction_type = 'order' at the
    // whole-order level, grouped by customer) — resolve via the order's
    // items' customer, same identity lookup as the order_item branch above.
    // If an order somehow spans multiple distinct introducer-attributed
    // customers, only one representative name is shown — not expected in
    // practice since each customer's referral fee only fires on their own
    // first order.
    const registeredOrderIds = new Set((regOrders ?? []).map((r) => r.order_id));
    const detectionOrderIds = orderIds.filter((id) => !registeredOrderIds.has(id));
    if (detectionOrderIds.length > 0) {
      const { data: items } = await admin.from("order_items").select("order_id, customer_id").in("order_id", detectionOrderIds);
      const custIds = [...new Set((items ?? []).map((i) => i.customer_id).filter((id): id is string => !!id))];
      const { data: customers } = custIds.length > 0 ? await admin.from("customers").select("id, party_id").in("id", custIds) : { data: [] };
      const custPartyById = new Map((customers ?? []).map((c) => [c.id, c.party_id]));
      const detectionPartyIds = [...new Set([...custPartyById.values()].filter((id): id is string => !!id))];
      const { data: detectionIndividuals } =
        detectionPartyIds.length > 0 ? await admin.from("individuals").select("party_id, full_name").in("party_id", detectionPartyIds) : { data: [] };
      const nameByPartyDetection = new Map((detectionIndividuals ?? []).map((i) => [i.party_id, i.full_name]));

      const nameByOrder = new Map<string, string>();
      for (const item of items ?? []) {
        if (nameByOrder.has(item.order_id)) continue; // first customer wins
        const party = item.customer_id ? custPartyById.get(item.customer_id) : null;
        const name = party ? nameByPartyDetection.get(party) : null;
        if (name) nameByOrder.set(item.order_id, name);
      }
      const referralPrefix = await t("payroll.line_item.referral_prefix");
      for (const orderId of detectionOrderIds) {
        descByKey.set(`introducer:order:${orderId}`, `${referralPrefix}${nameByOrder.get(orderId) ?? "—"}`);
      }
    }
  }

  return descByKey;
}

async function buildLineItems(
  admin: ReturnType<typeof createAdminClient>,
  records: { id: string; trigger_type: string; commission_amount: number; calculated_at: string; source_transaction_type: string; source_transaction_id: string }[],
  payeeAnalystId?: string
): Promise<CommissionLineItem[]> {
  const descByKey = await describeSourceTransactions(admin, records, payeeAnalystId);
  return records
    .map((r) => ({
      commission_record_id: r.id,
      trigger_type: r.trigger_type,
      commission_amount: Number(r.commission_amount),
      calculated_at: r.calculated_at,
      description: descByKey.get(`${r.trigger_type}:${r.source_transaction_type}:${r.source_transaction_id}`) ?? "—",
    }))
    .sort((a, b) => a.calculated_at.localeCompare(b.calculated_at));
}

export interface AnalystPayslipRow {
  id: string;
  payout_run_id: string;
  period_start: string;
  period_end: string;
  gross_amount: number;
}

export async function listAnalystPayslips(analystId: string): Promise<AnalystPayslipRow[]> {
  const admin = createAdminClient();
  const { data: payslips } = await admin
    .from("analyst_payslips")
    .select("id, payout_run_id, gross_amount, period_start, period_end")
    .eq("analyst_id", analystId)
    .order("created_at", { ascending: false });
  if (!payslips || payslips.length === 0) return [];

  // Fallback only for pre-migration-076 rows — see listPayeeSettlementRows().
  const runIds = payslips.filter((p) => !p.period_start).map((p) => p.payout_run_id);
  const { data: runs } =
    runIds.length > 0 ? await admin.from("commission_payout_runs").select("id, period_start, period_end").in("id", runIds) : { data: [] };
  const runById = new Map((runs ?? []).map((r) => [r.id, r]));

  // Merge same-month payslips from separate payout runs into one row — see
  // the matching note in listPayeeSettlementRows().
  const groups = new Map<string, { ids: string[]; payout_run_id: string; gross_amount: number; period_start: string; period_end: string }>();
  for (const p of payslips) {
    const run = runById.get(p.payout_run_id);
    const periodStart = p.period_start ?? run?.period_start ?? "";
    const periodEnd = p.period_end ?? run?.period_end ?? "";
    const key = `${periodStart}:${periodEnd}`;
    const existing = groups.get(key);
    if (existing) {
      existing.ids.push(p.id);
      existing.gross_amount += Number(p.gross_amount);
    } else {
      groups.set(key, { ids: [p.id], payout_run_id: p.payout_run_id, gross_amount: Number(p.gross_amount), period_start: periodStart, period_end: periodEnd });
    }
  }

  return [...groups.values()]
    .map((g) => ({ id: g.ids[0], payout_run_id: g.payout_run_id, period_start: g.period_start, period_end: g.period_end, gross_amount: g.gross_amount }))
    .sort((a, b) => b.period_start.localeCompare(a.period_start));
}

export interface AnalystPayslipDetail extends AnalystPayslipRow {
  analyst_id: string;
  analyst_name: string;
  line_items: CommissionLineItem[];
}

export async function getAnalystPayslipDetail(payslipId: string): Promise<AnalystPayslipDetail | null> {
  const admin = createAdminClient();
  const { data: payslip } = await admin
    .from("analyst_payslips")
    .select("id, payout_run_id, analyst_id, gross_amount, period_start, period_end")
    .eq("id", payslipId)
    .maybeSingle();
  if (!payslip) return null;

  // Fallback only for a pre-migration-076 row with no period of its own —
  // see listPayeeSettlementRows().
  const [{ data: run }, { data: analyst }] = await Promise.all([
    payslip.period_start
      ? Promise.resolve({ data: null })
      : admin.from("commission_payout_runs").select("period_start, period_end").eq("id", payslip.payout_run_id).maybeSingle(),
    admin.from("analysts").select("party_id").eq("id", payslip.analyst_id).maybeSingle(),
  ]);
  const { data: identity } = analyst ? await admin.from("individuals").select("full_name").eq("party_id", analyst.party_id).maybeSingle() : { data: null };

  const periodStart = payslip.period_start ?? run?.period_start ?? "";
  const periodEnd = payslip.period_end ?? run?.period_end ?? "";

  // Merges every analyst_payslips row for this same analyst+month, not just
  // this one — two separate payout runs can each produce their own payslip
  // for the same month (a tidy month-end run, then a later catch-up run for
  // stragglers), and this detail page should show the combined total/line
  // items either way was reached, matching the merged row in
  // listAnalystPayslips()/listPayeeSettlementRows().
  let grossAmount = Number(payslip.gross_amount);
  if (periodStart && periodEnd) {
    const { data: siblingPayslips } = await admin
      .from("analyst_payslips")
      .select("id, gross_amount")
      .eq("analyst_id", payslip.analyst_id)
      .eq("period_start", periodStart)
      .eq("period_end", periodEnd);
    if (siblingPayslips && siblingPayslips.length > 0) {
      grossAmount = siblingPayslips.reduce((sum, p) => sum + Number(p.gross_amount), 0);
    }
  }

  // Scoped by this analyst + month (not payout_run_id) so it picks up every
  // commission_record for this month regardless of which run swept it.
  let recordsQuery = admin
    .from("commission_records")
    .select("id, trigger_type, commission_amount, calculated_at, source_transaction_type, source_transaction_id")
    .eq("analyst_id", payslip.analyst_id)
    .eq("status", "paid");
  if (periodStart && periodEnd) {
    const periodEndExclusive = new Date(`${periodEnd}T00:00:00+08:00`);
    periodEndExclusive.setDate(periodEndExclusive.getDate() + 1);
    recordsQuery = recordsQuery
      .gte("calculated_at", new Date(`${periodStart}T00:00:00+08:00`).toISOString())
      .lt("calculated_at", periodEndExclusive.toISOString());
  } else {
    recordsQuery = recordsQuery.eq("payout_run_id", payslip.payout_run_id);
  }
  const { data: records } = await recordsQuery;

  return {
    id: payslip.id,
    payout_run_id: payslip.payout_run_id,
    period_start: periodStart,
    period_end: periodEnd,
    gross_amount: grossAmount,
    analyst_id: payslip.analyst_id,
    analyst_name: identity?.full_name ?? "—",
    line_items: await buildLineItems(admin, records ?? [], payslip.analyst_id),
  };
}

export interface IntroducerStatementRow {
  id: string;
  payout_run_id: string;
  period_start: string;
  period_end: string;
  gross_amount: number;
}

export async function listIntroducerStatements(introducerId: string): Promise<IntroducerStatementRow[]> {
  const admin = createAdminClient();
  const { data: statements } = await admin
    .from("introducer_commission_statements")
    .select("id, payout_run_id, gross_amount, period_start, period_end")
    .eq("introducer_id", introducerId)
    .order("created_at", { ascending: false });
  if (!statements || statements.length === 0) return [];

  // Fallback only for pre-migration-076 rows — see listPayeeSettlementRows().
  const runIds = statements.filter((s) => !s.period_start).map((s) => s.payout_run_id);
  const { data: runs } =
    runIds.length > 0 ? await admin.from("commission_payout_runs").select("id, period_start, period_end").in("id", runIds) : { data: [] };
  const runById = new Map((runs ?? []).map((r) => [r.id, r]));

  // Merge same-month statements from separate payout runs into one row — see
  // the matching note in listPayeeSettlementRows().
  const groups = new Map<string, { ids: string[]; payout_run_id: string; gross_amount: number; period_start: string; period_end: string }>();
  for (const s of statements) {
    const run = runById.get(s.payout_run_id);
    const periodStart = s.period_start ?? run?.period_start ?? "";
    const periodEnd = s.period_end ?? run?.period_end ?? "";
    const key = `${periodStart}:${periodEnd}`;
    const existing = groups.get(key);
    if (existing) {
      existing.ids.push(s.id);
      existing.gross_amount += Number(s.gross_amount);
    } else {
      groups.set(key, { ids: [s.id], payout_run_id: s.payout_run_id, gross_amount: Number(s.gross_amount), period_start: periodStart, period_end: periodEnd });
    }
  }

  return [...groups.values()]
    .map((g) => ({ id: g.ids[0], payout_run_id: g.payout_run_id, period_start: g.period_start, period_end: g.period_end, gross_amount: g.gross_amount }))
    .sort((a, b) => b.period_start.localeCompare(a.period_start));
}

export interface IntroducerStatementDetail extends IntroducerStatementRow {
  introducer_id: string;
  introducer_name: string;
  line_items: CommissionLineItem[];
}

export async function getIntroducerStatementDetail(statementId: string): Promise<IntroducerStatementDetail | null> {
  const admin = createAdminClient();
  const { data: statement } = await admin
    .from("introducer_commission_statements")
    .select("id, payout_run_id, introducer_id, gross_amount, period_start, period_end")
    .eq("id", statementId)
    .maybeSingle();
  if (!statement) return null;

  // Fallback only for a pre-migration-076 row with no period of its own —
  // see listPayeeSettlementRows().
  const [{ data: run }, { data: introducer }] = await Promise.all([
    statement.period_start
      ? Promise.resolve({ data: null })
      : admin.from("commission_payout_runs").select("period_start, period_end").eq("id", statement.payout_run_id).maybeSingle(),
    admin.from("introducers").select("party_id").eq("id", statement.introducer_id).maybeSingle(),
  ]);
  const { data: identity } = introducer
    ? await admin.from("individuals").select("full_name").eq("party_id", introducer.party_id).maybeSingle()
    : { data: null };

  const periodStart = statement.period_start ?? run?.period_start ?? "";
  const periodEnd = statement.period_end ?? run?.period_end ?? "";

  // Merges every introducer_commission_statements row for this same
  // introducer+month — see the matching note in getAnalystPayslipDetail().
  let grossAmount = Number(statement.gross_amount);
  if (periodStart && periodEnd) {
    const { data: siblingStatements } = await admin
      .from("introducer_commission_statements")
      .select("id, gross_amount")
      .eq("introducer_id", statement.introducer_id)
      .eq("period_start", periodStart)
      .eq("period_end", periodEnd);
    if (siblingStatements && siblingStatements.length > 0) {
      grossAmount = siblingStatements.reduce((sum, s) => sum + Number(s.gross_amount), 0);
    }
  }

  // Scoped by this introducer + month (not payout_run_id) — see the matching
  // note in getAnalystPayslipDetail().
  let recordsQuery = admin
    .from("commission_records")
    .select("id, trigger_type, commission_amount, calculated_at, source_transaction_type, source_transaction_id")
    .eq("introducer_id", statement.introducer_id)
    .eq("status", "paid");
  if (periodStart && periodEnd) {
    const periodEndExclusive = new Date(`${periodEnd}T00:00:00+08:00`);
    periodEndExclusive.setDate(periodEndExclusive.getDate() + 1);
    recordsQuery = recordsQuery
      .gte("calculated_at", new Date(`${periodStart}T00:00:00+08:00`).toISOString())
      .lt("calculated_at", periodEndExclusive.toISOString());
  } else {
    recordsQuery = recordsQuery.eq("payout_run_id", statement.payout_run_id);
  }
  const { data: records } = await recordsQuery;

  return {
    id: statement.id,
    payout_run_id: statement.payout_run_id,
    period_start: periodStart,
    period_end: periodEnd,
    gross_amount: grossAmount,
    introducer_id: statement.introducer_id,
    introducer_name: identity?.full_name ?? "—",
    line_items: await buildLineItems(admin, records ?? []),
  };
}

// Manual, one-off payslips for staff who are neither an analyst nor an
// introducer (e.g. an admin/finance employee) — migration 032. No
// commission engine to derive an amount from, so back office types it.
export interface StaffPayslipRow {
  id: string;
  party_id: string;
  full_name: string;
  period_start: string;
  period_end: string;
  gross_amount: number;
  description: string | null;
  created_at: string;
  document_type: "payslip" | "admin_fee";
  paid_at: string | null;
  receipt_no: string | null;
}

async function resolveStaffPayslips(
  admin: ReturnType<typeof createAdminClient>,
  rows: {
    id: string;
    party_id: string;
    period_start: string;
    period_end: string;
    gross_amount: number;
    description: string | null;
    created_at: string;
    document_type: string;
    paid_at: string | null;
    receipt_no: string | null;
  }[]
): Promise<StaffPayslipRow[]> {
  if (rows.length === 0) return [];
  const partyIds = [...new Set(rows.map((r) => r.party_id))];
  const { data: identities } = await admin.from("individuals").select("party_id, full_name").in("party_id", partyIds);
  const nameByParty = new Map((identities ?? []).map((i) => [i.party_id, i.full_name]));
  return rows.map((r) => ({
    id: r.id,
    party_id: r.party_id,
    full_name: nameByParty.get(r.party_id) ?? "—",
    period_start: r.period_start,
    period_end: r.period_end,
    gross_amount: Number(r.gross_amount),
    description: r.description,
    created_at: r.created_at,
    document_type: r.document_type === "admin_fee" ? "admin_fee" : "payslip",
    paid_at: r.paid_at,
    receipt_no: r.receipt_no,
  }));
}

// Back-office listing: every staff payslip ever issued.
export async function listAllStaffPayslips(): Promise<StaffPayslipRow[]> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("staff_payslips")
    .select("id, party_id, period_start, period_end, gross_amount, description, created_at, document_type, paid_at, receipt_no")
    .order("created_at", { ascending: false });
  return resolveStaffPayslips(admin, data ?? []);
}

// Self-view: explicitly filtered by the caller's own party_id, NOT relying
// on RLS alone — the staff_payslips policy's "or is_back_office()" clause
// means an unfiltered read would silently return everyone's payslips for
// any back-office caller. Same explicit-filter pattern as
// listAnalystPayslips(analystId)/listIntroducerStatements(introducerId)
// above, just keyed by party_id since staff have neither id.
export async function listMyStaffPayslips(partyId: string): Promise<StaffPayslipRow[]> {
  const supabase = await createServerSupabaseClient();
  const { data } = await supabase
    .from("staff_payslips")
    .select("id, party_id, period_start, period_end, gross_amount, description, created_at, document_type, paid_at, receipt_no")
    .eq("party_id", partyId)
    .order("created_at", { ascending: false });
  const admin = createAdminClient();
  return resolveStaffPayslips(admin, data ?? []);
}

export async function getStaffPayslipDetail(payslipId: string): Promise<StaffPayslipRow | null> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("staff_payslips")
    .select("id, party_id, period_start, period_end, gross_amount, description, created_at, document_type, paid_at, receipt_no")
    .eq("id", payslipId)
    .maybeSingle();
  if (!data) return null;
  const rows = await resolveStaffPayslips(admin, [data]);
  return rows[0] ?? null;
}

// Candidate list for the "issue a staff payslip" create form — the union of
// every portal login (an analyst could in principle also draw a fixed staff
// salary component) and every bare staff_members entry (migration 072) —
// someone registered for payroll purposes only, with no login account.
export async function listStaffPayslipRecipients(): Promise<{ party_id: string; name: string }[]> {
  const admin = createAdminClient();
  const [{ data: users }, { data: staffMembers }] = await Promise.all([
    admin.from("users").select("party_id"),
    admin.from("staff_members").select("party_id").eq("status", "active"),
  ]);
  const partyIds = [...new Set([...(users ?? []).map((u) => u.party_id), ...(staffMembers ?? []).map((s) => s.party_id)])];
  if (partyIds.length === 0) return [];
  const { data: identities } = await admin.from("individuals").select("party_id, full_name").in("party_id", partyIds);
  return (identities ?? []).map((i) => ({ party_id: i.party_id, name: i.full_name })).sort((a, b) => a.name.localeCompare(b.name));
}

// Management list for the "add a staff member" mini-form's own history —
// shown so back office can see who's already registered without a login.
export interface StaffMemberRow {
  id: string;
  party_id: string;
  full_name: string;
  status: "active" | "inactive";
}

export async function listStaffMembers(): Promise<StaffMemberRow[]> {
  const admin = createAdminClient();
  const { data } = await admin.from("staff_members").select("id, party_id, status").order("created_at", { ascending: false });
  if (!data || data.length === 0) return [];
  const partyIds = data.map((s) => s.party_id);
  const { data: identities } = await admin.from("individuals").select("party_id, full_name").in("party_id", partyIds);
  const nameByParty = new Map((identities ?? []).map((i) => [i.party_id, i.full_name]));
  return data.map((s) => ({
    id: s.id,
    party_id: s.party_id,
    full_name: nameByParty.get(s.party_id) ?? "—",
    status: s.status as "active" | "inactive",
  }));
}
