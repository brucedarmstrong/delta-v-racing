// Mod-only viewer for the homegrown telemetry counters (see server/core/telemetry.ts).
// Deliberately just a flat all-time/today table — no funnels or charts. Mirrors
// the overlay/card shell used by DailyCalendar.ts for visual consistency.

import { fetchTelemetrySummary } from './Telemetry';
import { TELEMETRY_EVENTS, type TelemetryEvent } from '../../shared/api';

export function showTelemetryStatsDialog(): void {
  const overlay = document.createElement('div');
  overlay.style.cssText = [
    'position:fixed', 'inset:0', 'z-index:2000',
    'display:flex', 'align-items:flex-start', 'justify-content:center',
    'background:rgba(0,0,0,0.82)', 'padding:16px', 'box-sizing:border-box',
    'overflow-y:auto',
  ].join(';');
  const close = (): void => overlay.remove();
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  const card = document.createElement('div');
  card.style.cssText = [
    'background:#0d0d1e', 'border:1.5px solid #335566', 'border-radius:10px',
    'padding:16px', 'width:min(420px,100%)', 'box-sizing:border-box',
    'display:flex', 'flex-direction:column', 'gap:12px',
    'font-family:Arial,sans-serif', 'color:#ccddff',
    'box-shadow:0 8px 32px rgba(0,0,0,0.85)',
  ].join(';');

  const headerRow = document.createElement('div');
  headerRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;';
  const title = document.createElement('div');
  title.textContent = 'Telemetry';
  title.style.cssText = 'font:bold 16px "Arial Black",Arial,sans-serif;color:#aaccff;';
  const closeBtn = document.createElement('button');
  closeBtn.textContent = '✕';
  closeBtn.style.cssText = 'background:none;border:none;color:#8899bb;font:18px Arial;cursor:pointer;padding:4px 8px;';
  closeBtn.addEventListener('click', () => close());
  headerRow.appendChild(title);
  headerRow.appendChild(closeBtn);
  card.appendChild(headerRow);

  const bodyEl = document.createElement('div');
  bodyEl.style.cssText = 'display:flex;flex-direction:column;gap:8px;';
  const loading = document.createElement('div');
  loading.textContent = 'Loading…';
  loading.style.cssText = 'text-align:center;color:#555588;font:14px Arial;padding:24px 0;';
  bodyEl.appendChild(loading);
  card.appendChild(bodyEl);

  overlay.appendChild(card);
  document.body.appendChild(overlay);

  fetchTelemetrySummary()
    .then(({ alltime, today, date }) => {
      bodyEl.innerHTML = '';

      const dateEl = document.createElement('div');
      dateEl.textContent = `"Today" column reflects ${date} (UTC)`;
      dateEl.style.cssText = 'font:11px Arial,sans-serif;color:#667799;text-align:center;';
      bodyEl.appendChild(dateEl);

      const table = document.createElement('div');
      table.style.cssText = 'display:grid;grid-template-columns:1fr auto auto;gap:4px 12px;';

      const mkHeader = (text: string, align: 'left' | 'right') => {
        const el = document.createElement('div');
        el.textContent = text;
        el.style.cssText = `font:bold 11px Arial,sans-serif;color:#667799;text-align:${align};` +
          'border-bottom:1px solid #223344;padding-bottom:4px;';
        return el;
      };
      table.appendChild(mkHeader('Event', 'left'));
      table.appendChild(mkHeader('Today', 'right'));
      table.appendChild(mkHeader('All-time', 'right'));

      // Fixed vocabulary order (TELEMETRY_EVENTS), not sorted by count — a
      // stable row order makes it easier to scan the same event run over run.
      const sorted: TelemetryEvent[] = [...TELEMETRY_EVENTS];
      for (const event of sorted) {
        const nameEl = document.createElement('div');
        nameEl.textContent = event;
        nameEl.style.cssText = 'font:12px Arial,sans-serif;color:#e8e8ff;';

        const todayEl = document.createElement('div');
        todayEl.textContent = String(today[event] ?? 0);
        todayEl.style.cssText = 'font:12px Arial,sans-serif;color:#88ccff;text-align:right;';

        const totalEl = document.createElement('div');
        totalEl.textContent = String(alltime[event] ?? 0);
        totalEl.style.cssText = 'font:12px Arial,sans-serif;color:#aaaaee;text-align:right;';

        table.appendChild(nameEl);
        table.appendChild(todayEl);
        table.appendChild(totalEl);
      }

      bodyEl.appendChild(table);
    })
    .catch(() => {
      bodyEl.innerHTML = '';
      const err = document.createElement('div');
      err.textContent = 'Failed to load telemetry.';
      err.style.cssText = 'text-align:center;color:#ff9966;font:13px Arial;padding:24px 0;';
      bodyEl.appendChild(err);
    });
}
