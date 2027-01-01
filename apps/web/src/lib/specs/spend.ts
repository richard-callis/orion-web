const object = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** Usage is stored as { [task_id]: { cost_usd, ... } }; anything else records no cost. null = no row records one. */
export function spendUsd(rows: readonly { usage: unknown }[]): number | null {
  const spent = rows.flatMap(r => Object.values(object(r.usage)).map(u => object(u).cost_usd))
    .filter((usd): usd is number => typeof usd === 'number' && Number.isFinite(usd) && usd >= 0)
  return spent.length ? spent.reduce((sum, usd) => sum + usd, 0) : null
}
