-- ============================================================================
-- Migration 078 — Let an institutional bulk-invoice order pick up its PIC
-- campaign's negotiated rate too, not just individual customer orders
--
-- calculate_report_override_commission() only ever found a channel_campaign
-- via customers.acquired_via_campaign_id — but an institutional bulk-invoice
-- order (orders.billing_mode = 'invoice', e.g. a school buying 14 detection
-- credits at once) has no customer_id at all on its order_items, so it could
-- never match a campaign even when one was clearly set up for that exact
-- institution (channel_campaigns.institution_party_id, migration 043 —
-- previously only used to prefill the institutional-order form, never
-- consulted here). Every such report fired at the generic global rate
-- instead of the negotiated one, with nothing surfacing the mismatch.
--
-- Adds a fallback: when the customer path finds no campaign, match the
-- order's own institution_party_id against an active channel_campaign for
-- that same institution.
-- ============================================================================

create or replace function calculate_report_override_commission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_campaign_id uuid;
  v_pic_analyst_id uuid;
  v_pic_report_override_amount numeric;
  v_pic_analyst_report_fee_amount numeric;
  v_leader_id uuid;
  v_rule record;
  v_cost numeric;
  v_standard_cost numeric;
  v_upgrade_cost numeric;
  v_expense_account uuid;
  v_liability_account uuid;
  v_entry_id uuid;
  v_intro_commission_id uuid;
  v_intro_deduction numeric;
begin
  if new.report_delivered_at is null or old.report_delivered_at is not null then
    return new;
  end if;
  if new.item_type not in ('detection_session', 'voucher_redemption') then
    return new;
  end if;

  -- ---- 1. Report override commission (to the leader, or the PIC if this
  -- item came through a channel campaign) ----
  v_campaign_id := null;
  v_pic_analyst_id := null;
  v_pic_report_override_amount := null;
  v_pic_analyst_report_fee_amount := null;
  if new.customer_id is not null then
    select acquired_via_campaign_id into v_campaign_id from customers where id = new.customer_id;
  end if;
  -- Migration 078 — fallback for institutional bulk-invoice orders, which
  -- have no customer_id at all: match the order's own institution_party_id
  -- against a channel_campaign set up for that same institution, so a
  -- negotiated PIC rate still applies.
  if v_campaign_id is null then
    select cc.id into v_campaign_id
    from orders o
    join channel_campaigns cc on cc.institution_party_id = o.institution_party_id and cc.status = 'active'
    where o.id = new.order_id and o.institution_party_id is not null
    order by cc.created_at desc
    limit 1;
  end if;
  if v_campaign_id is not null then
    select pic_analyst_id, pic_report_override_amount, pic_analyst_report_fee_amount
      into v_pic_analyst_id, v_pic_report_override_amount, v_pic_analyst_report_fee_amount
    from channel_campaigns where id = v_campaign_id;
  end if;

  if v_pic_analyst_id is not null then
    -- Migration 026: a project-fixed amount set on the campaign itself
    -- always wins over the global rule, and never changes even if the
    -- global default rate changes later.
    if v_pic_report_override_amount is not null then
      perform insert_item_commission(
        'report_override', new.id, 1, v_pic_analyst_id, null,
        'flat', null, v_pic_report_override_amount, null, new.subtotal
      );
    else
      select * into v_rule from get_active_rule('report_override', 1);
      if v_rule.calculation_type is not null then
        perform insert_item_commission(
          'report_override', new.id, 1, v_pic_analyst_id, null,
          v_rule.calculation_type, v_rule.rate_percent, v_rule.flat_amount, v_rule.cap_amount, new.subtotal
        );
      end if;
    end if;
  elsif new.analyst_id is not null then
    select assigned_leader_id into v_leader_id from analysts where id = new.analyst_id;
    if v_leader_id is not null then
      select * into v_rule from get_active_rule('report_override', 1);
      if v_rule.calculation_type is not null then
        perform insert_item_commission(
          'report_override', new.id, 1, v_leader_id, null,
          v_rule.calculation_type, v_rule.rate_percent, v_rule.flat_amount, v_rule.cap_amount, new.subtotal
        );
      end if;
    end if;
  end if;

  -- ---- 2. Analyst report fee (migration 025) — to the performing analyst
  -- directly. Migration 026: uses the campaign's fixed
  -- pic_analyst_report_fee_amount when this item came through a PIC channel
  -- campaign that has one set; otherwise falls back to the global rule.
  --
  -- Migration 071 (correcting migration 069): only the introducer's LEVEL 1
  -- commission (the direct introducer, paid once on this customer's first
  -- paid order) is netted off the analyst's fee on whichever single report
  -- is delivered FIRST for that customer, instead of being paid on top of
  -- it. Level 2 (that introducer's own upline) is a separate company-funded
  -- expense and never touches the analyst's fee. Locked via `for update` +
  -- offset_by_order_item_id so two reports delivered around the same time
  -- (e.g. two siblings from the same first order) can't both claim the same
  -- level-1 commission. Every other report for that customer pays the
  -- analyst the fee in full, since the introducer row is already consumed.
  -- PIC-campaign customers never reach this branch at all (handled above),
  -- so there's no overlap between the two acquisition channels.
  if new.analyst_id is not null then
    if v_campaign_id is not null and v_pic_analyst_report_fee_amount is not null then
      perform insert_item_commission(
        'analyst_report_fee', new.id, 1, new.analyst_id, null,
        'flat', null, v_pic_analyst_report_fee_amount, null, new.subtotal
      );
    else
      select * into v_rule from get_active_rule('analyst_report_fee', 1);
      if v_rule.calculation_type is not null then
        v_intro_commission_id := null;
        v_intro_deduction := null;
        if new.customer_id is not null then
          select id, commission_amount into v_intro_commission_id, v_intro_deduction
          from commission_records
          where trigger_type = 'introducer'
            and level_number = 1
            and customer_id = new.customer_id
            and offset_by_order_item_id is null
          order by calculated_at asc
          limit 1
          for update;
        end if;

        perform insert_item_commission(
          'analyst_report_fee', new.id, 1, new.analyst_id, null,
          v_rule.calculation_type, v_rule.rate_percent, v_rule.flat_amount, v_rule.cap_amount, new.subtotal,
          coalesce(v_intro_deduction, 0)
        );

        if v_intro_commission_id is not null then
          update commission_records set offset_by_order_item_id = new.id where id = v_intro_commission_id;
        end if;
      end if;
    end if;
  end if;

  -- ---- 3. Report cost (COGS), auto-posted immediately. Migration 060:
  -- standard/upgrade cost now read from settings.report_cost (editable at
  -- /admin/settings) instead of being hardcoded — falls back to the
  -- original RM25/RM125 if the settings row is ever missing. ----
  if new.report_tier is not null then
    select (value->>'standardCost')::numeric, (value->>'upgradeCost')::numeric
      into v_standard_cost, v_upgrade_cost
    from settings where key = 'report_cost';

    v_cost := case new.report_tier
      when 'standard' then coalesce(v_standard_cost, 25.00)
      when 'upgrade' then coalesce(v_upgrade_cost, 125.00)
      else 0
    end;
    select id into v_expense_account from chart_of_accounts where code = '5600';
    select id into v_liability_account from chart_of_accounts where code = '2100';
    if v_cost > 0 and v_expense_account is not null and v_liability_account is not null then
      insert into journal_entries (entry_date, source_type, source_id, description, posted_by)
      values (current_date, 'report_delivery', new.id, '报告制作成本 - ' || new.report_tier, 'system')
      returning id into v_entry_id;

      insert into journal_lines (journal_entry_id, account_id, debit, credit) values
        (v_entry_id, v_expense_account, v_cost, 0),
        (v_entry_id, v_liability_account, 0, v_cost);
    end if;
  end if;

  return new;
end;
$$;
