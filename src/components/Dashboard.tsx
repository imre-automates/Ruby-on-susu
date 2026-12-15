import { useEffect } from 'react';
import {
  Bar, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import { useCachedQuery } from '../lib/cache';
import { fmtMinutes } from '../lib/format';
import { supabase } from '../lib/supabase';
import { pendingRows } from '../lib/outbox';
import { dailyRollup, localDateKey, type DayRow } from '../lib/rollup';
import { useBabySettings } from '../lib/settings';
import type { Child, Diaper, Feed, Growth, Pump, Sleep } from '../lib/types';
import {
  COLORS, DIRECT_FEED_MEAN_KENT, DIRECT_ML_PER_FEED, directMlPerFeed, targetMlPerKg,
} from '../lib/types';

interface RawRows {
  feedRows: Feed[];
  pumpRows: Pump[];
  diaperRows: Diaper[];
  sleepRows: Sleep[];
  growthRows: Growth[];
}

interface Data {
  rows: DayRow[];
  hasWeighIn: boolean;
  formulaPct24: number | null; // formula share of intake over the past 24h
  pumped24: number; // mL pumped over the rolling past 24h
  sleepMin24: number; // minutes slept, overlapping the rolling past 24h
}

/** Minutes of [start, end] that overlap [winStart, winEnd] — end null means
 * still ongoing (an open sleep counts up to the window's end, i.e. now). */
function overlapMinutes(start: string, end: string | null, winStart: number, winEnd: number) {
  const s = Math.max(+new Date(start), winStart);
  const e = Math.min(end ? +new Date(end) : winEnd, winEnd);
  return Math.max(0, e - s) / 60000;
}

/** Raw rows (cache-first) merged with whatever's still sitting in the
 * outbox for this baby, THEN rolled up — so a bottle logged on this phone
 * five seconds ago, offline, already moves today's KPIs and charts. */
function computeData(raw: RawRows, child: Child): Data {
  const feedRows = [...raw.feedRows, ...(pendingRows('feeds', child.id) as unknown as Feed[])];
  const pumpRows = [...raw.pumpRows, ...(pendingRows('pumps', child.id) as unknown as Pump[])];
  const diaperRows = [...raw.diaperRows, ...(pendingRows('diapers', child.id) as unknown as Diaper[])];
  const sleepRows = [...raw.sleepRows, ...(pendingRows('sleeps', child.id) as unknown as Sleep[])];
  const growthRows = [...raw.growthRows, ...(pendingRows('growth', child.id) as unknown as Growth[])];
  const now = Date.now();
  const since24 = now - 24 * 3600 * 1000;

  // Formula share of estimated intake over the rolling past 24 hours.
  const f24 = feedRows.filter((f) => +new Date(f.ts) >= since24);
  const ml = (pred: (f: Feed) => boolean) =>
    f24.filter(pred).reduce((a, f) => a + (f.volume_ml ?? 0), 0);
  const formula24 = ml((f) => f.delivery === 'bottle' && f.substance === 'formula');
  const ebm24 = ml((f) => f.delivery === 'bottle' && f.substance === 'breast_milk');
  const ageNow = (Date.now() - +new Date(child.dob)) / 86400000;
  const directEst24 =
    f24.filter((f) => f.delivery === 'breast').length * directMlPerFeed(ageNow);
  const total24 = formula24 + ebm24 + directEst24;

  return {
    hasWeighIn: growthRows.length > 0,
    formulaPct24: total24 ? Math.round((formula24 / total24) * 100) : null,
    pumped24: pumpRows
      .filter((p) => +new Date(p.ts) >= since24)
      .reduce((a, p) => a + p.total_ml, 0),
    sleepMin24: sleepRows
      .reduce((a, s) => a + overlapMinutes(s.start_ts, s.end_ts, since24, now), 0),
    rows: dailyRollup({
      feeds: feedRows,
      pumps: pumpRows,
      diapers: diaperRows,
      sleeps: sleepRows,
      growth: growthRows,
      birthWeightG: child.birth_weight_g,
      dob: child.dob,
      fromDate: child.dob,
      toDate: localDateKey(new Date().toISOString()),
    }),
  };
}

export default function Dashboard({ child }: { child: Child }) {
  const { settings } = useBabySettings(child.id);
  const vis = settings.dashboard_visible;

  const { data: raw, reload, loading } = useCachedQuery<RawRows>(
    `dashboard:${child.id}`,
    async () => {
      const [feeds, pumps, diapers, sleeps, growth] = await Promise.all([
        supabase!.from('feeds').select('*').eq('child_id', child.id),
        supabase!.from('pumps').select('*').eq('child_id', child.id),
        supabase!.from('diapers').select('*').eq('child_id', child.id),
        supabase!.from('sleeps').select('*').eq('child_id', child.id),
        supabase!.from('growth').select('*').eq('child_id', child.id),
      ]);
      return {
        feedRows: (feeds.data ?? []) as Feed[],
        pumpRows: (pumps.data ?? []) as Pump[],
        diaperRows: (diapers.data ?? []) as Diaper[],
        sleepRows: (sleeps.data ?? []) as Sleep[],
        growthRows: (growth.data ?? []) as Growth[],
      };
    },
    [child.id],
  );

  useEffect(() => {
    // realtime + refetch when the tab regains focus: keep KPIs (and their
    // rolling/day windows) current while the app stays open on a phone
    const ch = supabase!
      .channel('dashboard')
      .on('postgres_changes', { event: '*', schema: 'public' }, () => reload())
      .subscribe();
    const onVis = () => {
      if (document.visibilityState === 'visible') reload();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      void supabase!.removeChannel(ch);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [reload]);

  if (loading) return <p className="pt-8 text-center text-slate-400">Crunching…</p>;
  const data = computeData(raw ?? {
    feedRows: [], pumpRows: [], diaperRows: [], sleepRows: [], growthRows: [],
  }, child);
  const { rows, hasWeighIn, formulaPct24, pumped24, sleepMin24 } = data;
  const today = rows[rows.length - 1];
  // Intake & diapers are calendar-day figures against daily targets, so their
  // warnings are paced by how much of the local day has elapsed — a quiet
  // morning shouldn't light every card red.
  const dayFrac = (Date.now() - new Date().setHours(0, 0, 0, 0)) / 86400000;
  const sleepWindow = rows.slice(-30);
  const sleepAvgMin = sleepWindow.length
    ? sleepWindow.reduce((a, r) => a + r.sleepMin, 0) / sleepWindow.length
    : 0;
  const chart = rows.slice(-30).map((r) => ({
    ...r, day: r.date.slice(5).replace('-', '/'), sleepAvg: sleepAvgMin,
  }));

  // Formula share: rolling 24h (headline), plus 7-day and all-time day-windows.
  const pct = (f: number, t: number) => (t ? Math.round((f / t) * 100) : null);
  const sum = (rs: DayRow[], k: keyof DayRow) => rs.reduce((a, r) => a + (r[k] as number), 0);
  const last7 = rows.slice(-7);
  const f7 = pct(sum(last7, 'formulaMl'), sum(last7, 'totalEstMl'));
  const fAll = pct(sum(rows, 'formulaMl'), sum(rows, 'totalEstMl'));

  const pumped7 = sum(last7, 'pumpedMl');
  // Total breast-milk supply = milk taken directly (modeled) + milk pumped.
  const supplyAll = sum(rows, 'directEstMl') + sum(rows, 'pumpedMl');

  // Manual override only affects the "Intake today" KPI tile — the chart's
  // Target line stays the weight-based calculation (rollup.ts), unaffected.
  const override = settings.target_intake_ml_override;
  const effectiveTarget = override ?? today.targetMl;
  const anyKpiVisible = vis.intake_today || vis.formula_pct || vis.diapers_today
    || vis.pumped_24h || vis.sleep_24h;
  const sleepHM = `${Math.floor(sleepMin24 / 60)}h ${Math.round(sleepMin24 % 60)}m`;

  return (
    <div className="space-y-4 pt-2">
      {anyKpiVisible && (
        <div className="grid grid-cols-2 gap-2">
          {vis.intake_today && (
            <Kpi label="Intake today (est)" value={`${today.totalEstMl} mL`}
              sub={effectiveTarget
                ? override
                  ? `target ${effectiveTarget} mL (manual override)`
                  : today.weightG
                    ? `target ${effectiveTarget} mL = ${(today.weightG / 1000).toFixed(2)} kg × ${
                        targetMlPerKg((Date.now() - +new Date(child.dob)) / 86400000)}${
                        hasWeighIn ? '' : ' (birth wt — add a weigh-in)'}`
                    : undefined
                : undefined}
              warn={!!effectiveTarget && today.totalEstMl < effectiveTarget * dayFrac * 0.8} />
          )}
          {vis.formula_pct && (
            <Kpi label="Formula % (24h)"
              value={formulaPct24 === null ? '—' : `${formulaPct24}%`}
              sub={`7-day ${f7 ?? '—'}% · all-time ${fAll ?? '—'}%`} />
          )}
          {vis.diapers_today && (
            <Kpi label="Diapers today" value={`${today.wet} 💧 / ${today.dirty} 💩`}
              sub="target ≥6 wet · ≥3 dirty / day"
              warn={today.wet < Math.floor(6 * dayFrac) || today.dirty < Math.floor(3 * dayFrac)} />
          )}
          {vis.pumped_24h && (
            <Kpi label="Pumped (last 24h)" value={`${pumped24} mL`}
              sub={`7-day ${pumped7} mL`} />
          )}
          {vis.sleep_24h && (
            <Kpi label="Sleep (last 24h)" value={sleepHM}
              sub="counts the portion of each sleep that falls in the last 24h" />
          )}
        </div>
      )}
      {anyKpiVisible && (
        <p className="-mt-2 px-1 text-[11px] text-slate-400">
          Intake &amp; diapers count the calendar day (warnings scale with the time
          of day); formula % and pumped are rolling 24-hour windows. Diaper targets
          are the newborn adequacy guide, applicable after ~day 5.
        </p>
      )}

      {vis.chart_intake && (
        <ChartCard title="Daily intake by source vs target"
          note={`Pink = modeled direct-breast estimate (${DIRECT_ML_PER_FEED} mL/feed once established, ramped down over days 0–14 for colostrum/transition; ±40%): direct intake can't be measured. Basis: Kent et al. 2006, mean ${DIRECT_FEED_MEAN_KENT} mL/feed. Target ramps 60→150 mL/kg over week 1.`}>
          <ComposedChart data={chart} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
            <XAxis dataKey="day" fontSize={10} tickMargin={4} />
            <YAxis fontSize={10} />
            <Tooltip content={<TotalTooltip />} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            <Bar dataKey="directEstMl" name="Direct (est)" stackId="a" fill={COLORS.direct} />
            <Bar dataKey="ebmMl" name="EBM" stackId="a" fill={COLORS.ebm} />
            <Bar dataKey="formulaMl" name="Formula" stackId="a" fill={COLORS.formula} />
            <Line dataKey="targetMl" name="Target" stroke={COLORS.grey}
              strokeDasharray="6 4" dot={false} />
          </ComposedChart>
        </ChartCard>
      )}

      {vis.chart_supply && (
        <ChartCard title="Breast-milk supply (direct + pumped)"
          note="Total milk produced per day: what the baby took directly at the breast (estimated) plus what you pumped, split L / R.">
          {supplyAll === 0 ? (
            <div className="flex h-[200px] items-center justify-center px-4 text-center text-xs text-slate-400">
              No direct feeds or pump sessions logged yet — log a breastfeed or a
              pump (🥛, with left &amp; right volumes) and this fills in.
            </div>
          ) : (
            <ComposedChart data={chart} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
              <XAxis dataKey="day" fontSize={10} tickMargin={4} />
              <YAxis fontSize={10} />
              <Tooltip content={<TotalTooltip />} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Bar dataKey="directEstMl" name="Direct (est)" stackId="s" fill={COLORS.direct} />
              <Bar dataKey="pumpedLeftMl" name="Pump L" stackId="s" fill={COLORS.left} />
              <Bar dataKey="pumpedRightMl" name="Pump R" stackId="s" fill={COLORS.right} />
            </ComposedChart>
          )}
        </ChartCard>
      )}

      {vis.chart_sleep && (
        <ChartCard title="Sleep per day"
          note={`Total time asleep per day, with the ${sleepWindow.length}-day average as a dashed line.`}>
          <ComposedChart data={chart} margin={{ top: 4, right: 4, left: -18, bottom: 0 }}>
            <XAxis dataKey="day" fontSize={10} tickMargin={4} />
            <YAxis fontSize={10} tickFormatter={(v: number) => `${Math.round(v / 60)}h`} />
            <Tooltip content={<SleepTooltip />} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            <Bar dataKey="sleepMin" name="Sleep" fill={COLORS.sleep} />
            <Line dataKey="sleepAvg" name="Average" stroke={COLORS.grey}
              strokeDasharray="6 4" dot={false} />
          </ComposedChart>
        </ChartCard>
      )}

      {!anyKpiVisible && !vis.chart_intake && !vis.chart_supply && !vis.chart_sleep && (
        <p className="pt-8 text-center text-sm text-slate-400">
          Everything on this dashboard is hidden — turn some back on in Settings.
        </p>
      )}
    </div>
  );
}

/** Sleep chart tooltip: the day's total plus the dashed Average line, both
 * in hours/minutes rather than raw minutes. */
function SleepTooltip({ active, payload, label }: {
  active?: boolean;
  payload?: { value?: number; dataKey?: string | number }[];
  label?: string | number;
}) {
  if (!active || !payload?.length) return null;
  const sleep = payload.find((p) => p.dataKey === 'sleepMin');
  const avg = payload.find((p) => p.dataKey === 'sleepAvg');
  return (
    <div className="rounded-xl border border-slate-200 bg-white/95 p-2.5 text-xs shadow-md">
      <div className="mb-1 font-semibold text-slate-500">{label}</div>
      {sleep && (
        <div style={{ color: COLORS.sleep }}>Sleep : {fmtMinutes(Number(sleep.value))}</div>
      )}
      {avg && (
        <div className="italic text-slate-500">Average : {fmtMinutes(Number(avg.value))}</div>
      )}
    </div>
  );
}

/** Chart tooltip with a bold Total of the stacked bars, so the day is easy to
 * compare against the italicized Target line (absent on the supply chart). */
function TotalTooltip({ active, payload, label }: {
  active?: boolean;
  payload?: { name?: string; value?: number | string; color?: string;
    dataKey?: string | number }[];
  label?: string | number;
}) {
  if (!active || !payload?.length) return null;
  const series = payload.filter((p) => p.dataKey !== 'targetMl');
  const target = payload.find((p) => p.dataKey === 'targetMl');
  const total = series.reduce((a, p) => a + (Number(p.value) || 0), 0);
  return (
    <div className="rounded-xl border border-slate-200 bg-white/95 p-2.5 text-xs shadow-md">
      <div className="mb-1 font-semibold text-slate-500">{label}</div>
      {series.map((p) => (
        <div key={String(p.dataKey)} style={{ color: p.color }}>
          {p.name} : {p.value}
        </div>
      ))}
      <div className="mt-1 font-bold text-slate-700 underline underline-offset-2">
        Total : {total}
      </div>
      {target && (
        <div className="italic text-slate-500">{target.name} : {target.value}</div>
      )}
    </div>
  );
}

function ChartCard({ title, note, children }: {
  title: string; note: string; children: React.ReactElement;
}) {
  return (
    <section className="rounded-2xl border border-slate-100 bg-white p-3 shadow-sm">
      <h2 className="mb-1 px-1 text-sm font-bold text-slate-600">{title}</h2>
      <p className="mb-2 px-1 text-xs text-slate-400">{note}</p>
      <ResponsiveContainer width="100%" height={260}>{children}</ResponsiveContainer>
    </section>
  );
}

function Kpi({ label, value, sub, warn }: {
  label: string; value: string; sub?: string; warn?: boolean;
}) {
  return (
    <div className={`rounded-2xl border p-3 shadow-sm ${
      warn ? 'border-red-200 bg-red-50' : 'border-slate-100 bg-white'
    }`}>
      <div className="text-xs font-semibold text-slate-400">{label}</div>
      <div className="mt-1 text-xl font-bold text-slate-700">{value}</div>
      {sub && <div className="text-xs text-slate-400">{sub}</div>}
    </div>
  );
}
