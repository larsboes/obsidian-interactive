import { App, MarkdownRenderChild, TFile } from 'obsidian';
import { chartData, kpiData, linkData, localPath, MAX_DATA_BYTES, parseView, rootDotfile, statsData, tableLinks, type Bar, type Card, type ChartView, type KpiSummary, type KpiView, type LineView, type LinkView, type StatsSummary, type StatsView } from './view-data';

export class InteractiveView extends MarkdownRenderChild {
  private active = false;
  private revision = 0;
  private watched = new Set<string>();
  private chartState = { metric: 'total', period: '' };

  constructor(el: HTMLElement, private app: App, private source: string, private owner: string) { super(el); }

  onload() {
    this.active = true;
    const vault = this.app.vault;
    const refresh = (file: { path: string }, oldPath?: string) => {
      if (this.watched.has(file.path) || (oldPath && this.watched.has(oldPath))) void this.render();
    };
    this.registerEvent(vault.on('modify', refresh));
    this.registerEvent(vault.on('create', refresh));
    this.registerEvent(vault.on('delete', refresh));
    this.registerEvent(vault.on('rename', refresh));
    // Dotfiles get no modify event; the raw adapter event covers a kpi snapshot that another app rewrites.
    this.registerEvent(vault.on('raw' as 'modify', ((path: string) => {
      if (rootDotfile(path) && this.watched.has(path)) void this.render();
    }) as never));
    void this.render();
  }

  onunload() { this.active = false; this.revision++; }

  private async read(path: string, extensions: string[]) {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error(`Local file not found: ${path}`);
    if (!extensions.includes(file.extension.toLowerCase())) throw new Error(`Supported file types: ${extensions.join(', ')}.`);
    if (file.stat.size > MAX_DATA_BYTES) throw new Error('Data exceeds 1 MiB. Choose a smaller input.');
    const raw = await this.app.vault.read(file).catch(() => { throw new Error(`Could not read local file: ${path}`); });
    if (raw.length > MAX_DATA_BYTES) throw new Error('Data exceeds 1 MiB. Choose a smaller input.');
    return { raw, format: file.extension.toLowerCase() };
  }

  /** Root dotfiles are not in the vault index, so read them through the adapter. */
  private async readDotfile(path: string) {
    const adapter = this.app.vault.adapter;
    const stat = await adapter.stat(path).catch(() => null);
    if (!stat || stat.type !== 'file') throw new Error(`Local file not found: ${path}`);
    if (stat.size > MAX_DATA_BYTES) throw new Error('Data exceeds 1 MiB. Choose a smaller input.');
    return adapter.read(path).catch(() => { throw new Error(`Could not read local file: ${path}`); });
  }

  private async render() {
    const revision = ++this.revision;
    const el = this.containerEl;
    const current = () => this.active && revision === this.revision;
    const watched = this.watched = new Set();
    try {
      const spec = parseView(this.source);
      const dotfile = spec.view === 'kpi' ? rootDotfile(spec.data) : null;
      const data = dotfile ?? (spec.data ? localPath(spec.data, this.owner) : undefined);
      if (data) watched.add(data);
      if (spec.view === 'links' && spec.table) watched.add(this.owner);
      let paint: (root: HTMLElement) => void;
      if (spec.view === 'chart' && data) {
        const file = await this.read(data, ['csv', 'json']);
        const bars = chartData(file.raw, file.format === 'csv' ? 'csv' : 'json', spec);
        paint = (root) => renderChart(root, spec, bars, this.chartState);
      } else if (spec.view === 'line' && data) {
        const file = await this.read(data, ['csv', 'json']);
        const bars = chartData(file.raw, file.format === 'csv' ? 'csv' : 'json', spec);
        paint = (root) => renderLine(root, spec, bars);
      } else if (spec.view === 'stats' && data) {
        const file = await this.read(data, ['csv', 'json']);
        const stats = statsData(file.raw, file.format === 'csv' ? 'csv' : 'json', spec);
        paint = (root) => renderStats(root, spec, stats);
      } else if (spec.view === 'kpi' && data) {
        const raw = dotfile ? await this.readDotfile(dotfile) : (await this.read(data, ['json'])).raw;
        const summary = kpiData(raw, spec);
        paint = (root) => renderKpi(root, spec, summary);
      } else if (spec.view === 'links') {
        let cards: Card[] = [];
        let cacheError = false;
        if (data) {
          try { cards = linkData((await this.read(data, ['json'])).raw); }
          catch (error) { if (!spec.table) throw error; cacheError = true; }
        }
        if (spec.table) cards = tableLinks((await this.read(this.owner, ['md'])).raw, spec, cards);
        const preview = (image: string) => {
          try {
            const path = localPath(image, data ?? this.owner);
            if (!/\.(?:avif|gif|jpe?g|png|webp)$/i.test(path)) return null;
            watched.add(path);
            const file = this.app.vault.getAbstractFileByPath(path);
            return file instanceof TFile ? this.app.vault.getResourcePath(file) : null;
          } catch { return null; }
        };
        paint = (root) => {
          if (cacheError) root.createEl('p', { cls: 'interactive-view-muted', text: 'Preview cache unavailable; showing the original links.' });
          renderCards(root, spec, cards, preview);
        };
      } else throw new Error('Missing chart data.');
      if (!current()) return;
      el.empty();
      const root = el.createDiv({ cls: 'interactive-view' });
      if (spec.title) root.createDiv({ cls: 'interactive-view-title', text: spec.title });
      paint(root);
    } catch (error) {
      if (!current()) return;
      el.empty();
      el.createEl('p', { cls: 'html-embed-error', text: error instanceof Error ? error.message : 'Could not render the local view.' });
    }
  }
}

function renderChart(root: HTMLElement, spec: ChartView, bars: Bar[], state: { metric: string; period: string }) {
  if (!bars.length) { root.createEl('p', { text: 'No data rows.' }); return; }
  const toolbar = root.createDiv({ cls: 'interactive-view-controls' });
  function select(label: string, options: [string, string][], value: string) {
    const field = toolbar.createEl('label', { text: label });
    const input = field.createEl('select');
    for (const [value, text] of options) input.createEl('option', { text, attr: { value } });
    if (options.some(([option]) => option === value)) input.value = value;
    return input;
  }
  const month = spec.group === 'month' ? select('Period', [['', 'All months'], ...bars.map((bar): [string, string] => [bar.label, bar.label])], state.period) : null;
  let metricValue = state.metric === 'count' && spec.count ? 'count' : 'total';
  if (spec.count) {
    const field = toolbar.createEl('div', { cls: 'interactive-segmented-field' });
    field.createSpan({ cls: 'interactive-view-muted', text: 'Measure' });
    const group = field.createDiv({ cls: 'interactive-segmented', attr: { role: 'group', 'aria-label': 'Measure' } });
    const options: [string, string][] = [['total', spec.label], ['count', spec.count]];
    const buttons = options.map(([val, text]) => {
      const btn = group.createEl('button', {
        text,
        attr: { type: 'button', 'aria-pressed': String(val === metricValue) },
      });
      btn.addEventListener('click', () => {
        if (metricValue === val) return;
        metricValue = val;
        for (const [b, v] of buttons) b.setAttribute('aria-pressed', String(v === metricValue));
        paint();
      });
      return [btn, val] as const;
    });
  }
  if (!toolbar.childElementCount) toolbar.remove();
  const summary = root.createEl('p', { attr: { 'aria-live': 'polite' } });
  const plot = root.createEl('ul', { cls: 'interactive-bars' });
  function paint() {
    state.metric = metricValue;
    state.period = month?.value ?? '';
    const count = state.metric === 'count';
    const filtered = bars.filter((bar) => !state.period || state.period === bar.label);
    const value = (bar: Bar) => count ? bar.count : bar.total;
    const format = new Intl.NumberFormat(undefined, spec.unit && !count ? { style: 'currency', currency: spec.unit } : { maximumFractionDigits: 4 });
    // Keep the scale stable while filtering a period; a negative value extends left from zero.
    const lo = Math.min(0, ...bars.map(value)), hi = Math.max(0, ...bars.map(value));
    const position = (n: number) => hi === lo ? 0 : (n - lo) / (hi - lo) * 100;
    const name = count ? spec.count! : spec.label;
    summary.textContent = `${name} total: ${format.format(filtered.reduce((sum, bar) => sum + value(bar), 0))}`;
    plot.setAttribute('aria-label', name);
    plot.replaceChildren();
    for (const bar of filtered) {
      const row = plot.createEl('li', { cls: 'interactive-bar' });
      row.createSpan({ text: bar.label });
      const track = row.createSpan({ cls: 'interactive-bar-track', attr: { 'aria-hidden': 'true' } });
      const fill = track.createSpan({ cls: 'interactive-bar-fill' });
      fill.style.left = `${position(Math.min(0, value(bar)))}%`;
      fill.style.width = `${Math.abs(position(value(bar)) - position(0))}%`;
      row.createSpan({ text: format.format(value(bar)) });
    }
  }
  month?.addEventListener('change', paint);
  paint();
}

function renderKpi(root: HTMLElement, spec: KpiView, summary: KpiSummary) {
  const grid = root.createDiv({ cls: 'interactive-stats interactive-kpi' });
  for (const { label, value, unit } of summary.values) {
    const card = grid.createDiv({ cls: 'interactive-stat-card' });
    card.createSpan({ cls: 'interactive-stat-label', text: label });
    const line = card.createDiv({ cls: 'interactive-kpi-line' });
    line.createEl('strong', { cls: 'interactive-stat-value', text: value });
    if (unit && value !== '—') line.createSpan({ cls: 'interactive-kpi-unit', text: unit });
  }
  if (summary.trend) renderSparkline(root, summary.trend, spec.trend ?? '');
  if (summary.updated) {
    const hours = (Date.now() - summary.updated.getTime()) / 3_600_000;
    const ago = hours < 1 ? 'less than an hour ago' : hours < 48 ? `${Math.round(hours)} h ago` : `${Math.round(hours / 24)} days ago`;
    root.createDiv({
      cls: 'interactive-view-muted interactive-kpi-updated' + (hours > 72 ? ' is-stale' : ''),
      text: `Updated ${ago}`,
      attr: { title: summary.updated.toLocaleString() },
    });
  }
}

/** A small line of the series, oldest left. The last point is marked. */
function renderSparkline(root: HTMLElement, series: number[], label: string) {
  const w = 160, h = 32, pad = 3;
  const min = Math.min(...series), max = Math.max(...series);
  const span = max - min || 1;
  const pts = series.map((v, i) => [pad + (i * (w - 2 * pad)) / (series.length - 1), h - pad - ((v - min) / span) * (h - 2 * pad)]);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('class', 'interactive-kpi-trend');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${label}: ${series.map((v) => (Number.isInteger(v) ? v : v.toFixed(1))).join(', ')}`);
  const line = document.createElementNS(ns, 'polyline');
  line.setAttribute('points', pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' '));
  svg.appendChild(line);
  const [lx, ly] = pts[pts.length - 1];
  const dot = document.createElementNS(ns, 'circle');
  dot.setAttribute('cx', lx.toFixed(1)); dot.setAttribute('cy', ly.toFixed(1)); dot.setAttribute('r', '2.5');
  svg.appendChild(dot);
  root.appendChild(svg);
}

function renderStats(root: HTMLElement, spec: StatsView, stats: StatsSummary) {
  if (!stats.count) { root.createEl('p', { text: 'No data rows.' }); return; }
  const format = new Intl.NumberFormat(undefined, spec.unit ? { style: 'currency', currency: spec.unit } : { maximumFractionDigits: 2 });
  const grid = root.createDiv({ cls: 'interactive-stats' });
  const items: [string, string][] = [
    [`Total (${spec.label})`, format.format(stats.total)],
    ['Average', format.format(stats.average)],
    ['Peak', format.format(stats.max)],
    ['Records', String(stats.count)],
  ];
  for (const [label, value] of items) {
    const card = grid.createDiv({ cls: 'interactive-stat-card' });
    card.createSpan({ cls: 'interactive-stat-label', text: label });
    card.createEl('strong', { cls: 'interactive-stat-value', text: value });
  }
}

function renderLine(root: HTMLElement, spec: LineView, bars: Bar[]) {
  if (!bars.length) { root.createEl('p', { text: 'No data rows.' }); return; }
  const format = new Intl.NumberFormat(undefined, spec.unit ? { style: 'currency', currency: spec.unit } : { maximumFractionDigits: 2 });
  const values = bars.map((b) => b.total);
  const lo = Math.min(0, ...values), hi = Math.max(0, ...values);
  const span = hi - lo || 1;
  const w = 640, h = 160, padX = 12, padY = 14;
  const xAt = (i: number) => bars.length === 1 ? w / 2 : padX + (i / (bars.length - 1)) * (w - padX * 2);
  const yAt = (v: number) => h - padY - ((v - lo) / span) * (h - padY * 2);
  const zeroY = yAt(0);
  const pts = bars.map((b, i) => `${xAt(i).toFixed(1)},${yAt(b.total).toFixed(1)}`);
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('class', 'interactive-line-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', spec.label);
  const axis = document.createElementNS(svgNS, 'line');
  axis.setAttribute('x1', String(padX));
  axis.setAttribute('x2', String(w - padX));
  axis.setAttribute('y1', zeroY.toFixed(1));
  axis.setAttribute('y2', zeroY.toFixed(1));
  axis.setAttribute('class', 'interactive-line-axis');
  svg.appendChild(axis);
  const area = document.createElementNS(svgNS, 'polygon');
  area.setAttribute('points', `${xAt(0).toFixed(1)},${zeroY.toFixed(1)} ${pts.join(' ')} ${xAt(bars.length - 1).toFixed(1)},${zeroY.toFixed(1)}`);
  area.setAttribute('class', 'interactive-line-area');
  svg.appendChild(area);
  const line = document.createElementNS(svgNS, 'polyline');
  line.setAttribute('points', pts.join(' '));
  line.setAttribute('class', 'interactive-line-path');
  svg.appendChild(line);
  for (const [i, bar] of bars.entries()) {
    const dot = document.createElementNS(svgNS, 'circle');
    dot.setAttribute('cx', xAt(i).toFixed(1));
    dot.setAttribute('cy', yAt(bar.total).toFixed(1));
    dot.setAttribute('r', '3.5');
    dot.setAttribute('class', 'interactive-line-dot');
    const title = document.createElementNS(svgNS, 'title');
    title.textContent = `${bar.label}: ${format.format(bar.total)}`;
    dot.appendChild(title);
    svg.appendChild(dot);
  }
  root.appendChild(svg);
  const foot = root.createDiv({ cls: 'interactive-line-footer interactive-view-muted' });
  foot.createSpan({ text: bars[0].label });
  foot.createSpan({ text: `${spec.label}: ${format.format(values.reduce((a, b) => a + b, 0))}` });
  foot.createSpan({ text: bars[bars.length - 1].label });
}

function renderCards(root: HTMLElement, spec: LinkView, cards: Card[], resource: (image: string) => string | null) {
  if (!cards.length) { root.createEl('p', { text: 'No links to preview.' }); return; }
  const list = root.createEl('ul', { cls: `interactive-links is-${spec.layout}` });
  for (const card of cards) {
    const item = list.createEl('li');
    const anchor = item.createEl('a', {
      cls: 'interactive-link-card',
      attr: { href: card.url.href, target: '_blank', rel: 'noopener noreferrer' },
    });
    const preview = anchor.createSpan({ cls: 'interactive-link-image', attr: { 'aria-hidden': 'true' } });
    preview.createSpan({ text: card.url.hostname.slice(0, 1).toUpperCase() });
    const src = card.image ? resource(card.image) : null;
    if (src) {
      const image = preview.createEl('img', { attr: { alt: '', loading: 'lazy', decoding: 'async' } });
      image.addEventListener('error', () => image.remove(), { once: true });
      image.src = src;
    }
    const body = anchor.createSpan({ cls: 'interactive-link-body' });
    body.createEl('strong', { text: card.title });
    body.createSpan({ cls: 'interactive-view-muted', text: card.url.hostname });
    if (card.details.length) body.createSpan({ text: card.details.map(({ label, value }) => `${label}: ${value}`).join(' · ') });
    if (card.description) body.createSpan({ text: card.description });
    if (card.captured) body.createSpan({ cls: 'interactive-view-muted', text: `Preview captured ${card.captured}` });
  }
}
