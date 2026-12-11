import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Live, MasterStatus, Stats, Status } from '../types'

// Zeigt bei jedem Session-Start eine Übersicht wie /stats: als Band über dem
// Eingabefeld und als Panel. Die Zahlen kommen aus den Session-Dateien
// (~/.claude/projects/**/*.jsonl). Jede Datei wird nur einmal ganz gelesen,
// danach nur das, was neu dazugekommen ist (Zwischenstand in $.store).

const CACHE_KEY = 'files-v2'
const CHUNK = 4 * 1024 * 1024

const stats = atom({ plugin: 'stats-uebersicht', key: 'stats' } as const, null, { shape: 'stats-2' })
const status = atom({ plugin: 'stats-uebersicht', key: 'status' } as const, 'idle' as Status)
const error = atom({ plugin: 'stats-uebersicht', key: 'error' } as const, '')
const isExpanded = atom({ plugin: 'stats-uebersicht', key: 'isExpanded' } as const, false)

function fromB64(b64: string): Uint8Array {
  const U = Uint8Array as any
  if (typeof U.fromBase64 === "function") return U.fromBase64(b64)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

// ---------- Zwischenstand je Datei ----------

type Tok = { in: number; out: number; cr: number; cw: number }

type FileAgg = {
  offset: number
  isMain: boolean
  /** Session-ID: Dateiname der Haupt-Session, bei Subagents der Ordnername */
  session: string
  /** erste getippte Nachricht von dir? null = noch keine gesehen */
  isHuman: boolean | null
  days: Record<string, number>
  hours: number[]
  models: Record<string, Tok>
  first: number
  last: number
  seen: string[]
}

const emptyAgg = (isMain: boolean, session: string): FileAgg => ({
  offset: 0,
  isMain,
  session,
  isHuman: null,
  days: {},
  hours: new Array(24).fill(0),
  models: {},
  first: 0,
  last: 0,
  seen: [],
})

const pad = (n: number) => String(n).padStart(2, '0')
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

function eatLine(agg: FileAgg, line: string, seen: Set<string>) {
  if (line.indexOf('"timestamp"') < 0) return
  let row: any
  try {
    row = JSON.parse(line)
  } catch {
    return
  }
  const ts = Date.parse(row?.timestamp ?? '')
  if (!Number.isFinite(ts)) return
  if (row.type !== 'user' && row.type !== 'assistant') return
  if (agg.first === 0 || ts < agg.first) agg.first = ts
  if (ts > agg.last) agg.last = ts
  // Wie die App: Aktivität = alle Nachrichten (deine und Claudes) der Haupt-Sessions
  if (agg.isMain) {
    const d = new Date(ts)
    const k = dayKey(d)
    agg.days[k] = (agg.days[k] ?? 0) + 1
    const h = d.getHours()
    agg.hours[h] = (agg.hours[h] ?? 0) + 1
    // Wie die App: nur Sessions, deren erste Nachricht du selbst getippt hast
    if (agg.isHuman === null && row.type === 'user' && !row.isMeta) {
      agg.isHuman = row.origin?.kind === 'human'
    }
  }
  if (row.type !== 'assistant') return
  const msg = row.message
  const model: string = msg?.model ?? ''
  if (!model.startsWith('claude')) return
  const id = `${msg?.id ?? ''}:${row.requestId ?? ''}`
  if (seen.has(id)) return
  seen.add(id)
  const u = msg?.usage ?? {}
  const t = (agg.models[model] ??= { in: 0, out: 0, cr: 0, cw: 0 })
  t.in += u.input_tokens ?? 0
  t.out += u.output_tokens ?? 0
  t.cr += u.cache_read_input_tokens ?? 0
  t.cw += u.cache_creation_input_tokens ?? 0
}

async function scanFile($: any, path: string, size: number, agg: FileAgg) {
  const seen = new Set(agg.seen)
  const decoder = new TextDecoder()
  while (agg.offset < size) {
    const length = Math.min(CHUNK, size - agg.offset)
    const { base64 } = await $.fs.read(path, { as: 'bytes', offset: agg.offset, length })
    const bytes = fromB64(base64)
    if (bytes.length === 0) break
    let end = bytes.lastIndexOf(10)
    if (end < 0) {
      // Zeile ist länger als ein Stück: am Dateiende nehmen, sonst überspringen
      if (agg.offset + bytes.length >= size) end = bytes.length - 1
      else {
        agg.offset += bytes.length
        continue
      }
    }
    const text = decoder.decode(bytes.subarray(0, end + 1))
    for (const line of text.split('\n')) if (line) eatLine(agg, line, seen)
    agg.offset += end + 1
    if (end + 1 < bytes.length && agg.offset + (bytes.length - end - 1) >= size) break // halbe letzte Zeile: beim nächsten Mal
  }
  agg.seen = [...seen].slice(-300)
}

function parentDir(p: string) {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return i < 0 ? p : p.slice(0, i)
}

async function listJsonl($: any, root: string) {
  const out: { path: string; size: number; isMain: boolean; session: string }[] = []
  const projects = await $.fs.list(root).catch(() => [])
  for (const proj of projects) {
    if (proj.kind !== 'dir') continue
    const pdir = `${root}/${proj.name}`
    const entries = await $.fs.list(pdir).catch(() => [])
    for (const f of entries) {
      if (f.kind === 'file' && f.name.endsWith('.jsonl')) {
        out.push({ path: `${pdir}/${f.name}`, size: f.size, isMain: true, session: f.name.slice(0, -6) })
      } else if (f.kind === 'dir') {
        const sub = `${pdir}/${f.name}/subagents`
        const subs = await $.fs.list(sub).catch(() => [])
        for (const s of subs) {
          if (s.kind === 'file' && s.name.endsWith('.jsonl')) {
            out.push({ path: `${sub}/${s.name}`, size: s.size, isMain: false, session: f.name })
          }
        }
      }
    }
  }
  return out
}

// ---------- Zusammenrechnen ----------

function combine(aggs: FileAgg[]): Stats {
  const human = new Set(aggs.filter(a => a.isMain && a.isHuman === true).map(a => a.session))
  const days: Record<string, number> = {}
  const hours = new Array(24).fill(0)
  const models: Record<string, Tok> = {}
  let sessions = 0
  let longest = 0
  for (const a of aggs) {
    if (!human.has(a.session)) continue // von anderen Sessions gestartete zählen nicht (wie in der App)
    for (const [k, v] of Object.entries(a.days)) days[k] = (days[k] ?? 0) + v
    a.hours.forEach((v, i) => (hours[i] += v))
    for (const [k, v] of Object.entries(a.models)) {
      const t = (models[k] ??= { in: 0, out: 0, cr: 0, cw: 0 })
      t.in += v.in
      t.out += v.out
      t.cr += v.cr
      t.cw += v.cw
    }
    if (a.isMain && a.first > 0) {
      sessions += 1
      longest = Math.max(longest, a.last - a.first)
    }
  }
  const active = Object.keys(days).filter(k => (days[k] ?? 0) > 0).sort()
  const today = new Date()
  const todayKey = dayKey(today)
  const shift = (k: string, n: number) => {
    const [y = 0, m = 1, d = 1] = k.split("-").map(Number)
    return dayKey(new Date(y, m - 1, d + n))
  }
  let longestStreak = 0
  let run = 0
  let prev = ''
  for (const k of active) {
    run = prev && shift(prev, 1) === k ? run + 1 : 1
    longestStreak = Math.max(longestStreak, run)
    prev = k
  }
  let currentStreak = 0
  let cursor = days[todayKey] ? todayKey : shift(todayKey, -1)
  while (days[cursor]) {
    currentStreak += 1
    cursor = shift(cursor, -1)
  }
  let spanDays = 0
  if (active.length) {
    const [y = 0, m = 1, d = 1] = active[0]!.split("-").map(Number)
    spanDays = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - new Date(y, m - 1, d).getTime()) / 86400000) + 1
  }
  const mostActiveDay = active.reduce<string | null>((best, k) => (best === null || (days[k] ?? 0) > (days[best] ?? 0) ? k : best), null)
  const maxHour = Math.max(...hours)
  const list = Object.entries(models)
    .map(([model, t]) => ({ model, tokens: t.in + t.out + t.cr + t.cw }))
    .sort((a, b) => b.tokens - a.tokens)
  const sum = (f: (t: Tok) => number) => Object.values(models).reduce((s, t) => s + f(t), 0)
  const parts = { input: sum(t => t.in), output: sum(t => t.out), cacheRead: sum(t => t.cr), cacheWrite: sum(t => t.cw) }
  return {
    totalTokens: parts.input + parts.output + parts.cacheRead + parts.cacheWrite,
    parts,
    models: list,
    sessions,
    longestSessionMs: longest,
    activeDays: active.length,
    spanDays,
    currentStreak,
    longestStreak,
    mostActiveDay,
    peakHour: maxHour > 0 ? hours.indexOf(maxHour) : null,
    days,
    updatedAt: Date.now(),
  }
}

let isScanning = false

async function refresh($: any) {
  if (isScanning) return
  isScanning = true
  await update($, status, () => 'loading' as Status)
  try {
    const { transcriptPath } = await $.session.info()
    const root = parentDir(parentDir(transcriptPath))
    const cache: Record<string, FileAgg> = ((await $.store.get(CACHE_KEY)) as any) ?? {}
    const files = await listJsonl($, root)
    const next: Record<string, FileAgg> = {}
    for (const f of files) {
      let agg = cache[f.path]
      if (!agg || f.size < agg.offset) agg = emptyAgg(f.isMain, f.session)
      if (agg.offset < f.size) await scanFile($, f.path, f.size, agg)
      next[f.path] = agg
    }
    await $.store.set(CACHE_KEY, next)
    await $.store.delete('files-v1').catch(() => undefined) // alter Zwischenstand von Version 0.1
    await update($, stats, () => combine(Object.values(next)))
    await update($, status, () => 'ready' as Status)
  } catch (err: any) {
    await update($, error, () => String(err?.message ?? err))
    await update($, status, () => 'error' as Status)
  } finally {
    isScanning = false
  }
}

// ---------- Anzeige ----------

const fmtTokens = (n: number) => {
  const de = (x: number) => x.toFixed(1).replace('.', ',')
  return n >= 1e9 ? `${de(n / 1e9)} Mrd.` : n >= 1e6 ? `${de(n / 1e6)} Mio.` : n >= 1e3 ? `${de(n / 1e3)}k` : String(n)
}

const fmtDuration = (ms: number) => {
  const min = Math.round(ms / 60000)
  if (min < 60) return `${min} Min.`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} Std. ${min % 60} Min.`
  return `${Math.floor(h / 24)} T. ${h % 24} Std.`
}

const MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez']
const fmtDay = (k: string | null) => {
  if (!k) return '–'
  const [, m = 1, d = 1] = k.split("-").map(Number)
  return `${d}. ${MONTHS[m - 1]}`
}

const prettyModel = (id: string) => {
  const m = /claude-([a-z]+)-(\d+)-(\d+)/.exec(id)
  if (!m) return id
  const fam = m[1] ?? ""
  return `${fam.charAt(0).toUpperCase()}${fam.slice(1)} ${m[2]}.${m[3]}`
}


// Modelle mit weniger als 1 % der Tokens werden nicht angezeigt
const shownModels = (s: Stats) => s.models.filter(m => m.tokens / Math.max(1, s.totalTokens) >= 0.01)

const SHADES = ['#3b3b3b', '#1b3a63', '#235ea8', '#3b8beb', '#8cc8ff']
const shade = (n: number, max: number) => (n <= 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4)))

// Heatmap: 8 Zeilen (Monate + Mo–So), ohne Legende, damit alles ohne Scrollen passt
function Heatmap({ ui, s, weeks }: { ui: any; s: Stats; weeks: number }) {
  const { Box, Text } = ui
  const today = new Date()
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const mondayOffset = (end.getDay() + 6) % 7
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - mondayOffset - (weeks - 1) * 7)
  const max = Math.max(1, ...Object.values(s.days))
  const labels = ['Mo', '  ', 'Mi', '  ', 'Fr', '  ', 'So']
  let monthRow = '   '
  let lastMonth = -1
  for (let w = 0; w < weeks; w++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7)
    if (d.getMonth() !== lastMonth) {
      monthRow = monthRow.padEnd(3 + w * 2) + MONTHS[d.getMonth()]
      lastMonth = d.getMonth()
    }
  }
  const rows = labels.map((label, r) => {
    // gleiche Farben hintereinander zu einem Text zusammenfassen (weniger Elemente im Band)
    const runs: { level: number; text: string }[] = []
    for (let w = 0; w < weeks; w++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7 + r)
      const level = d > end ? -1 : shade(s.days[dayKey(d)] ?? 0, max)
      const cell = level < 0 ? '  ' : '■ '
      const last = runs[runs.length - 1]
      if (last && last.level === level) last.text += cell
      else runs.push({ level, text: cell })
    }
    return (
      <Text mono>
        <Text dimColor>{`${label} `}</Text>
        {runs.map(run => (run.level < 0 ? <Text>{run.text}</Text> : <Text color={SHADES[run.level]}>{run.text}</Text>))}
      </Text>
    )
  })
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text mono dimColor>{monthRow.slice(0, 3 + weeks * 2)}</Text>
      {rows}
    </Box>
  )
}

// Wie in der App: Bezeichnung links (gedimmt), Wert rechtsbündig (fett)
const pairs = (ui: any, items: [string, string, boolean?][], width: number) => {
  const { Box, Text } = ui
  return (
    <Box flexDirection="column" minWidth={width} flexShrink={0}>
      {items.map(([k, v, strong]) => (
        <Box flexDirection="row" justifyContent="space-between" columnGap={2}>
          <Text dimColor>{k}</Text>
          <Text bold={strong ?? true}>{v}</Text>
        </Box>
      ))}
    </Box>
  )
}

const FACTS_W = 32
const TOKENS_W = 30

// Alles in einem Block von 8 Zeilen nebeneinander: Heatmap | Kennzahlen | Tokens
function Details({ ui, s, columns, roomy }: { ui: any; s: Stats; columns: number; roomy: boolean }) {
  const { Box } = ui
  const fav = s.models[0]
  const days = (n: number) => `${n} ${n === 1 ? 'Tag' : 'Tage'}`
  const facts: [string, string, boolean?][] = [
    ['Lieblingsmodell', fav ? prettyModel(fav.model) : '–'],
    ['Sessions', String(s.sessions)],
    ['Längste Session', fmtDuration(s.longestSessionMs)],
    ['Aktuelle Serie', days(s.currentStreak)],
    ['Längste Serie', days(s.longestStreak)],
    ['Aktive Tage', `${s.activeDays}/${s.spanDays}`],
    ['Aktivster Tag', fmtDay(s.mostActiveDay)],
    ['Meist aktiv', s.peakHour === null ? '–' : `${s.peakHour}–${s.peakHour + 1} Uhr`],
  ]
  const tokens: [string, string, boolean?][] = [
    ['Eingabe', fmtTokens(s.parts.input), false],
    ['Ausgabe', fmtTokens(s.parts.output), false],
    ['Cache-Lesen', fmtTokens(s.parts.cacheRead), false],
    ['Cache-Schreiben', fmtTokens(s.parts.cacheWrite), false],
    ['Gesamt', fmtTokens(s.totalTokens)],
    ...shownModels(s).slice(0, 3).map(
      m => [prettyModel(m.model), `${Math.round((m.tokens / Math.max(1, s.totalTokens)) * 100)} %`, false] as [string, string, boolean],
    ),
  ]
  const gap = 5
  // Was rechts neben die Heatmap passt, kommt mit; die Heatmap nimmt den Rest der Breite
  const showTokens = columns >= 3 + 8 * 2 + gap + FACTS_W + gap + TOKENS_W
  const rest = columns - FACTS_W - gap - (showTokens ? TOKENS_W + gap : 0) - 3
  const weeks = Math.max(8, Math.min(30, Math.floor(rest / 2)))
  return (
    <Box flexDirection="row" columnGap={gap} marginBottom={roomy ? 1 : 0}>
      {Heatmap({ ui, s, weeks })}
      {pairs(ui, facts, FACTS_W)}
      {showTokens && pairs(ui, tokens, TOKENS_W)}
    </Box>
  )
}

// ---------- Desktop: Grafik als SVG ----------

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa']
const fmtInt = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')

const SVG_STYLE = `
  .t{font-family:'Segoe UI',system-ui,sans-serif;fill:#e8edf3}
  .d{font-family:'Segoe UI',system-ui,sans-serif;fill:#8a93a0}
  .l0{fill:#262b33}.l1{fill:#1b3a63}.l2{fill:#235ea8}.l3{fill:#3b8beb}.l4{fill:#8cc8ff}
  .track{fill:#262b33}
  .tile{transform-box:fill-box;transform-origin:center;animation:pop .45s cubic-bezier(.2,1.4,.4,1) both}
  .tile:hover{stroke:#d4e9ff;stroke-width:1.5}
  .grow{transform-box:fill-box;transform-origin:left;animation:grow .7s cubic-bezier(.2,.9,.3,1) both}
  .fade{animation:fade .6s ease both}
  .today{animation:glow 2.4s ease-in-out infinite}
  @keyframes pop{from{opacity:0;transform:scale(.2)}to{opacity:1;transform:scale(1)}}
  @keyframes grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
  @keyframes fade{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
  @keyframes glow{0%,100%{stroke-opacity:.25}50%{stroke-opacity:1}}
  .sep{fill:#343b46}
  @media (prefers-reduced-motion: reduce){*{animation:none!important}}
  @media (prefers-color-scheme: light){
    .t{fill:#1c2430}.d{fill:#6b7480}.sep{fill:#d3dbe6}.l0,.track{fill:#e6ecf3}.l1{fill:#bdd9fb}.l2{fill:#7fb4f5}.l3{fill:#3b8beb}.l4{fill:#1d5fb8}
  }`

function heatmapSvg(s: Stats, weeks: number, x0: number, y0: number) {
  const today = new Date()
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const mondayOffset = (end.getDay() + 6) % 7
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - mondayOffset - (weeks - 1) * 7)
  const max = Math.max(1, ...Object.values(s.days))
  const step = 13
  const size = 10.5
  const gx = x0 + 22
  const gy = y0 + 16
  let out = ''
  let lastMonth = -1
  let lastLabel = -99
  for (let w = 0; w < weeks; w++) {
    const first = new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7)
    if (first.getMonth() !== lastMonth) {
      lastMonth = first.getMonth()
      // Name nur, wenn genug Platz zum vorigen ist (sonst überlappen „Jul“ und „Aug“)
      if (w - lastLabel >= 3 && w < weeks - 1) {
        out += `<text class="d" x="${gx + w * step}" y="${y0 + 9}" font-size="10">${MONTHS[first.getMonth()]}</text>`
        lastLabel = w
      }
    }
    for (let r = 0; r < 7; r++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7 + r)
      if (d > end) continue
      const n = s.days[dayKey(d)] ?? 0
      const isToday = d.getTime() === end.getTime()
      const tip = `${WEEKDAYS[d.getDay()]}, ${d.getDate()}. ${MONTHS[d.getMonth()]}: ${n ? `${fmtInt(n)} Nachrichten` : 'keine Aktivität'}`
      out += `<rect class="tile l${shade(n, max)}${isToday ? ' today' : ''}" x="${gx + w * step}" y="${gy + r * step}" width="${size}" height="${size}" rx="2.6"${isToday ? ' stroke="#8cc8ff" stroke-width="1.5"' : ''} style="animation-delay:${(w * 18 + r * 6) | 0}ms"><title>${esc(tip)}</title></rect>`
    }
  }
  for (const [r, label] of [[0, 'Mo'], [2, 'Mi'], [4, 'Fr'], [6, 'So']] as const) {
    out += `<text class="d" x="${x0}" y="${gy + r * step + 9}" font-size="10">${label}</text>`
  }
  const ly = gy + 7 * step + 14
  out += `<text class="d" x="${gx}" y="${ly}" font-size="10">Weniger</text>`
  for (let i = 0; i < 5; i++) out += `<rect class="l${i}" x="${gx + 46 + i * 13}" y="${ly - 9}" width="10" height="10" rx="2.4"/>`
  out += `<text class="d" x="${gx + 46 + 5 * 13 + 4}" y="${ly}" font-size="10">Mehr</text>`
  return { svg: out, width: 22 + weeks * step }
}

function statsSvg(s: Stats, opts: { width: number; height: number }) {
  const W = opts.width
  const H = opts.height
  // Spalten: Heatmap | große Zahl + Kennzahlen | Tokens
  const tokW = 190
  const midW = 250
  const gap = 34
  // Heatmap so breit wie möglich; der Rest verteilt sich als Abstand
  const weeks = Math.max(10, Math.min(52, Math.floor((W - tokW - midW - 2 * 48 - 24) / 13)))
  const heat = heatmapSvg(s, weeks, 0, Math.max(4, Math.round((H - 125) / 2)))
  const mx = heat.width + gap
  const tx = mx + midW + gap
  const fav = s.models[0]
  const dayWord = (n: number) => `${n} ${n === 1 ? 'Tag' : 'Tage'}`
  let mid = ''
  mid += `<text class="d fade" x="${mx}" y="14" font-size="10.5" letter-spacing=".6">TOKENS GESAMT</text>`
  mid += `<text class="t fade" x="${mx}" y="44" font-size="30" font-weight="700" style="animation-delay:80ms">${esc(fmtTokens(s.totalTokens))}</text>`
  const peakText = s.peakHour === null ? '' : ` · meist aktiv ${s.peakHour}–${s.peakHour + 1} Uhr`
  mid += `<text class="d fade" x="${mx}" y="62" font-size="11" style="animation-delay:120ms">${esc(`Lieblingsmodell ${fav ? prettyModel(fav.model) : '–'}${peakText}`)}</text>`
  const cells: [string, string][] = [
    ['Sessions', String(s.sessions)],
    ['Längste Session', fmtDuration(s.longestSessionMs)],
    ['Serie', `${dayWord(s.currentStreak)}${s.currentStreak > 0 ? ' 🔥' : ''}`],
    ['Rekord-Serie', dayWord(s.longestStreak)],
    ['Aktive Tage', `${s.activeDays}/${s.spanDays}`],
    ['Aktivster Tag', fmtDay(s.mostActiveDay)],
  ]
  cells.forEach(([k, v], i) => {
    const cx = mx + (i % 2) * 118
    const cy = 92 + Math.floor(i / 2) * 36
    const delay = 160 + i * 50
    mid += `<text class="t fade" x="${cx}" y="${cy}" font-size="14.5" font-weight="650" style="animation-delay:${delay}ms">${esc(v)}</text>`
    mid += `<text class="d fade" x="${cx}" y="${cy + 14}" font-size="10.5" style="animation-delay:${delay}ms">${esc(k)}</text>`
  })
  // Tokens: Zeilen mit dünnen Balken (Wurzel-Skala, damit kleine Werte sichtbar bleiben)
  let tok = `<text class="d fade" x="${tx}" y="14" font-size="10.5" letter-spacing=".6">TOKENS NACH ART</text>`
  const parts: [string, number, string][] = [
    ['Eingabe', s.parts.input, '#8cc8ff'],
    ['Ausgabe', s.parts.output, '#3b8beb'],
    ['Cache-Lesen', s.parts.cacheRead, '#235ea8'],
    ['Cache-Schreiben', s.parts.cacheWrite, '#4f9cf0'],
  ]
  const top = Math.sqrt(Math.max(1, ...parts.map(p => p[1])))
  parts.forEach(([k, v, color], i) => {
    const y = 34 + i * 24
    const w = Math.max(3, (Math.sqrt(v) / top) * tokW)
    tok += `<text class="t fade" x="${tx}" y="${y}" font-size="11.5" style="animation-delay:${100 + i * 60}ms">${esc(k)}</text>`
    tok += `<text class="t fade" x="${tx + tokW}" y="${y}" font-size="11.5" font-weight="650" text-anchor="end" style="animation-delay:${100 + i * 60}ms">${esc(fmtTokens(v))}</text>`
    tok += `<rect class="track" x="${tx}" y="${y + 5}" width="${tokW}" height="4" rx="2"/>`
    tok += `<rect class="grow" x="${tx}" y="${y + 5}" width="${w.toFixed(1)}" height="4" rx="2" fill="${color}" style="animation-delay:${200 + i * 80}ms"/>`
  })
  tok += `<text class="d fade" x="${tx}" y="${34 + 4 * 24 + 6}" font-size="10.5" letter-spacing=".6">MODELLE</text>`
  shownModels(s).slice(0, 2).forEach((m, i) => {
    const y = 34 + 4 * 24 + 24 + i * 22
    const share = m.tokens / Math.max(1, s.totalTokens)
    tok += `<text class="t fade" x="${tx}" y="${y}" font-size="11.5">${esc(prettyModel(m.model))}</text>`
    tok += `<text class="t fade" x="${tx + tokW}" y="${y}" font-size="11.5" font-weight="650" text-anchor="end">${Math.round(share * 100)} %</text>`
    tok += `<rect class="track" x="${tx}" y="${y + 5}" width="${tokW}" height="4" rx="2"/>`
    tok += `<rect class="grow" x="${tx}" y="${y + 5}" width="${Math.max(3, share * tokW).toFixed(1)}" height="4" rx="2" fill="url(#accent)" style="animation-delay:${500 + i * 80}ms"/>`
  })
  // drei eigene Grafiken (gleiches Koordinatensystem, je ein Ausschnitt),
  // damit das Band sie über die ganze Breite verteilen kann
  const doc = (x: number, w: number, body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${H}" viewBox="${x} 0 ${w} ${H}"><defs><linearGradient id="accent" x1="0" x2="1"><stop offset="0" stop-color="#3b8beb"/><stop offset="1" stop-color="#8cc8ff"/></linearGradient><style>${SVG_STYLE}</style></defs>${body}</svg>`
  return {
    H,
    heat: doc(0, heat.width, heat.svg),
    heatW: heat.width,
    mid: doc(mx, midW, mid),
    midW,
    tok: doc(tx, tokW + 2, tok),
    tokW: tokW + 2,
    sep: `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="${H - 20}" viewBox="0 0 1 ${H - 20}"><style>${SVG_STYLE}</style><rect class="sep" width="1" height="${H - 20}"/></svg>`,
  }
}

// kleiner Verlauf der letzten 14 Tage für die eingeklappte Zeile
function sparkSvg(s: Stats) {
  const today = new Date()
  const vals: number[] = []
  for (let i = 13; i >= 0; i--) vals.push(s.days[dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - i))] ?? 0)
  const max = Math.max(1, ...vals)
  const bars = vals
    .map((v, i) => {
      const h = Math.max(2, (v / max) * 16)
      return `<rect x="${i * 6}" y="${18 - h}" width="4" height="${h.toFixed(1)}" rx="1.5" fill="${v ? '#3b8beb' : '#3d4654'}" opacity="${v ? 0.55 + 0.45 * (v / max) : 0.5}"/>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="84" height="18" viewBox="0 0 84 18">${bars}</svg>`
}

// ---------- Live: Kontext, Limits, Cache (Claude Codes eigene Zahlen, kein Modell-Aufruf) ----------

const live = atom({ plugin: 'stats-uebersicht', key: 'live' } as const, null, { shape: 'live-1' })
const now = atom({ plugin: 'stats-uebersicht', key: 'now' } as const, 0)
const master = atom({ plugin: 'stats-uebersicht', key: 'master' } as const, 'idle' as MasterStatus)
const masterNote = atom({ plugin: 'stats-uebersicht', key: 'masterNote' } as const, '')
const undoText = atom({ plugin: 'stats-uebersicht', key: 'undoText' } as const, '')

function toLive(u: { context: any; rateLimits: any[]; promptCache?: any }): Live {
  const rl = (kind: string) => u.rateLimits.find(r => r.kind === kind)
  const five = rl('five_hour')
  const seven = rl('seven_day')
  return {
    contextPercent: typeof u.context?.percent === 'number' ? u.context.percent : null,
    contextTokens: typeof u.context?.tokens === 'number' ? u.context.tokens : null,
    contextWindow: u.context?.window ?? 0,
    fiveHour: five ? five.percentUsed : null,
    fiveHourReset: five?.resetsAt ?? null,
    sevenDay: seven ? seven.percentUsed : null,
    sevenDayReset: seven?.resetsAt ?? null,
    cacheExpiresAt: typeof u.promptCache?.expiresAt === 'number' ? u.promptCache.expiresAt : null,
    cacheWarm: !!u.promptCache?.isWarm,
  }
}

async function refreshLive($: any, from?: any) {
  const u = from ?? (await $.session.usage())
  const t = await $.clock.now()
  await update($, live, () => toLive(u))
  await update($, now, () => t)
}

/** Minuten, die der Cache noch warm ist; 0 = kalt */
export function cacheMinutesLeft(l: Live | null, t: number): number {
  if (!l || !l.cacheWarm || l.cacheExpiresAt === null) return 0
  const ms = l.cacheExpiresAt - t
  return ms > 0 ? Math.ceil(ms / 60000) : 0
}

const ringColor = (p: number | null) => (p === null ? '#5a6472' : p >= 90 ? '#ef5b5b' : p >= 75 ? '#f0b44c' : '#3b8beb')
const pct = (p: number | null) => (p === null ? '–' : `${Math.round(p)} %`)
const fmtReset = (iso: string | null) => {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const today = new Date()
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return d.toDateString() === today.toDateString() ? `um ${hm}` : `${WEEKDAYS[d.getDay()]} ${hm}`
}

type Ring = { key: string; label: string; p: number | null; tip: string }

function rings(l: Live | null): Ring[] {
  const ctx = l?.contextPercent ?? null
  return [
    {
      key: 'ctx',
      label: 'Kontext',
      p: ctx,
      tip: l && l.contextTokens !== null ? `Kontext: ${fmtTokens(l.contextTokens)} von ${fmtTokens(l.contextWindow)} Tokens` : 'Kontext: noch keine Antwort in dieser Session',
    },
    { key: '5h', label: '5 Std.', p: l?.fiveHour ?? null, tip: `5-Stunden-Limit: ${pct(l?.fiveHour ?? null)} genutzt${l?.fiveHourReset ? `, neu ${fmtReset(l.fiveHourReset)}` : ''}` },
    { key: '7d', label: '7 Tage', p: l?.sevenDay ?? null, tip: `7-Tage-Limit: ${pct(l?.sevenDay ?? null)} genutzt${l?.sevenDayReset ? `, neu ${fmtReset(l.sevenDayReset)}` : ''}` },
  ]
}

const RING_W = 66
/** Desktop: drei kleine Ringe, Prozent und Name rechts daneben */
export function ringsSvg(l: Live | null) {
  const H = 26
  const r = 9
  const c = 2 * Math.PI * r
  const body = rings(l)
    .map((g, i) => {
      const x = i * RING_W
      const cx = x + 11
      const p = Math.max(0, Math.min(100, g.p ?? 0))
      const dash = ((p / 100) * c).toFixed(2)
      return (
        `<g><title>${esc(g.tip)}</title>` +
        `<circle class="track-r" cx="${cx}" cy="13" r="${r}" fill="none" stroke-width="3.5"/>` +
        (g.p === null
          ? ''
          : `<circle class="arc" cx="${cx}" cy="13" r="${r}" fill="none" stroke="${ringColor(g.p)}" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="${dash} ${c.toFixed(2)}" transform="rotate(-90 ${cx} 13)"/>`) +
        `<text class="t" x="${x + 25}" y="12" font-size="11" font-weight="650">${esc(pct(g.p))}</text>` +
        `<text class="d" x="${x + 25}" y="23" font-size="9">${esc(g.label)}</text></g>`
      )
    })
    .join('')
  const W = RING_W * 3 - 8
  const style = `${SVG_STYLE}.track-r{stroke:#262b33}.arc{animation:fade .6s ease both}@media (prefers-color-scheme: light){.track-r{stroke:#e6ecf3}}`
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><style>${style}</style>${body}</svg>`, W, H }
}

/** Terminal: Viertelkreise als Ring-Ersatz */
const ringGlyph = (p: number | null) => (p === null ? '○' : p < 12.5 ? '○' : p < 37.5 ? '◔' : p < 62.5 ? '◑' : p < 87.5 ? '◕' : '●')

// ---------- Master-Prompt: der einzige Modell-Aufruf, nur auf Knopfdruck ----------

export const MASTER_MODEL = 'sonnet'

export const MASTER_SYSTEM = `Du schreibst Prompts für Claude Code um. Du bekommst einen Entwurf, den der Nutzer gleich an Claude schicken will.
Mach daraus einen stärkeren, ehrgeizigeren Prompt:
- Behalte Absicht, Fakten, Namen, Dateien, Links und Einschränkungen des Entwurfs genau bei. Erfinde keine Fakten, Dateien oder Anforderungen, die der Nutzer nicht gemeint haben kann.
- Mach das Ziel klar und ehrgeizig: was am Ende fertig sein soll und woran man erkennt, dass es richtig gut ist (Qualitätsmaßstab, Definition von „fertig“).
- Ergänze, wo es passt: Kontext, Schritte oder Prüfungen (testen, gegenchecken), Randfälle, gewünschtes Antwortformat.
- Schreib in der Sprache des Entwurfs und in der Du-Form/Ansprache des Entwurfs. Kurz und klar statt aufgebläht; Listen nur, wo sie helfen.
- Gib NUR den fertigen Prompt zurück: keine Einleitung, keine Erklärung, keine Anführungszeichen, kein Codeblock drumherum.`

export function cleanReply(text: string) {
  let t = text.trim()
  const fence = /^```[a-zA-Z]*\n([\s\S]*?)\n```$/.exec(t)
  if (fence) t = fence[1]!.trim()
  return t
}

let isMastering = false

async function masterPrompt($: any) {
  if (isMastering) return
  const box = await $.prompt.read()
  const draft = (box.text ?? '').trim()
  if (!draft) {
    await update($, masterNote, () => 'Erst einen Entwurf ins Eingabefeld tippen')
    return
  }
  isMastering = true
  await update($, master, () => 'working' as MasterStatus)
  await update($, masterNote, () => '')
  try {
    const r = await $.model.complete({
      model: MASTER_MODEL,
      system: MASTER_SYSTEM,
      prompt: `Entwurf:\n<<<\n${draft}\n>>>`,
      maxTokens: 3000,
      timeoutMs: 120000,
    })
    if (!r.isAnswered) {
      await update($, master, () => 'error' as MasterStatus)
      await update($, masterNote, () => `Master-Prompt fehlgeschlagen (${r.reason}${r.status ? ` ${r.status}` : ''})`)
      return
    }
    const better = cleanReply(r.text)
    const nowBox = await $.prompt.read()
    if ((nowBox.text ?? '').trim() !== draft) {
      // Du hast inzwischen weitergetippt: nichts überschreiben
      await update($, master, () => 'idle' as MasterStatus)
      await update($, masterNote, () => 'Entwurf hat sich geändert, nichts ersetzt')
      return
    }
    const filled = await $.prompt.fill({ text: better, mode: 'replace' })
    if (!filled.isFilled && filled.refusal !== 'unanswered') {
      await update($, master, () => 'error' as MasterStatus)
      await update($, masterNote, () => 'Eingabefeld hat den Text nicht angenommen')
      return
    }
    await update($, undoText, () => box.text)
    await update($, master, () => 'idle' as MasterStatus)
    await update($, masterNote, () => 'Neuer Prompt steht im Feld, erst lesen, dann senden')
  } catch (err: any) {
    await update($, master, () => 'error' as MasterStatus)
    await update($, masterNote, () => `Master-Prompt fehlgeschlagen: ${String(err?.message ?? err)}`)
  } finally {
    isMastering = false
  }
}

async function undoMaster($: any) {
  const old = await read($, undoText)
  if (!old) return
  await $.prompt.fill({ text: old, mode: 'replace' })
  await update($, undoText, () => '')
  await update($, masterNote, () => 'Dein Entwurf ist zurück')
}

let ticker: { cancel?: () => void } | null = null

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'stats-uebersicht',
      description: 'Klappt deine /stats-Übersicht über dem Eingabefeld auf (und aktualisiert sie)',
    })
    void refresh($)
    void refreshLive($).catch(() => undefined)
    // Uhr für die Cache-Minuten: alle 20 s neu zeichnen (liest nur die Uhr)
    try {
      ticker?.cancel?.()
      ticker = $.clock.every(20000, () => {
        void $.clock.now().then((t: number) => update($, now, () => t)).catch(() => undefined)
      }) as any
    } catch {
      ticker = null // ohne Uhr zählen die Minuten bei der nächsten Antwort weiter
    }
    return next(e)
  })

  // Claude Code meldet neue Zahlen nach jeder Antwort und wenn sich ein Limit bewegt
  on('session.measure', async ($, e, next) => {
    await refreshLive($, e).catch(() => undefined)
    return next(e)
  })

  // Neuer Prompt abgeschickt: „Zurück“ gilt nicht mehr
  on('prompt.submit', async ($, e, next) => {
    try {
      await Promise.all([update($, undoText, () => ''), update($, masterNote, () => '')])
    } catch {
      // nie das Abschicken blockieren
    }
    return next(e)
  })

  on('command.run', { command: 'stats-uebersicht' }, async $ => {
    await update($, isExpanded, () => true)
    await refresh($)
    return { text: 'Stats-Übersicht aufgeklappt und aktualisiert.' }
  })

  // Band über dem Eingabefeld: Kurzfassung, mit „Details“ klappt es nach oben auf
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const s = await read($, stats)
    const st = await read($, status)
    const open = await read($, isExpanded)
    const ui = $.ui.resolve(e)
    const { Box, Text, Button } = ui
    const fav = s?.models[0]
    const summary = s
      ? `${fmtTokens(s.totalTokens)} Tokens${fav ? ` · ${prettyModel(fav.model)}` : ''}`
      : st === 'error'
        ? 'Stats konnten nicht gelesen werden'
        : 'Stats werden gelesen …'
    const toggle = <Button key="toggle" label={open ? 'Weniger' : 'Details'} onPress={() => update($, isExpanded, v => !v)} />

    // Live-Zeile: Ringe, Cache, Master-Prompt
    const l = await read($, live)
    const t = (await read($, now)) || (await $.clock.now().catch(() => 0))
    const mst = await read($, master)
    const note = await read($, masterNote)
    const undo = await read($, undoText)
    const left = cacheMinutesLeft(l, t)
    const cacheText = left > 0 ? `Cache warm ${left} Min.` : 'Cache kalt'
    const cacheColor = left > 0 ? (left <= 5 ? '#f0b44c' : '#5cc98a') : '#8a93a0'
    const masterBtn = (
      <Button key="master" label={mst === 'working' ? 'Master-Prompt läuft …' : 'Master-Prompt'} onPress={() => masterPrompt($)} />
    )
    const undoBtn = undo ? <Button key="undo" label="Zurück" onPress={() => undoMaster($)} /> : null
    const noteText = note ? <Text color={mst === 'error' ? '#ef5b5b' : undefined} dimColor={mst !== 'error'}>{note}</Text> : null

    if (e.surface === 'desktop') {
      const { Svg } = ui as any
      const ring = ringsSvg(l)
      // Was nicht in die Zeile passt, fällt weg (erst Modell, dann Verlauf, dann Tokens), statt umzubrechen
      const px = (chars: number) => Math.ceil(chars * 7.4)
      const GAP = 16
      const tokText = s ? `${fmtTokens(s.totalTokens)} Tokens` : ''
      const modelText = fav ? prettyModel(fav.model) : ''
      const btn = (label: string) => px(label.length) + 26 + GAP
      let used =
        ring.W + GAP + px(cacheText.length + 2) + GAP +
        btn(mst === 'working' ? 'Master-Prompt läuft …' : 'Master-Prompt') + btn(open ? 'Weniger' : 'Details') +
        (undo ? btn('Zurück') : 0) + (note ? px(note.length) + GAP : 0)
      const room = Math.round(e.props.bodyColumns * 7.6)
      const take = (w: number, ok: boolean) => (ok && used + w <= room ? ((used += w), true) : false)
      const fit = { tokens: false, spark: false, model: false }
      fit.tokens = take(px(tokText.length) + GAP, !open && !!s)
      fit.spark = take(84 + GAP, fit.tokens)
      fit.model = take(px(modelText.length) + GAP, fit.tokens && !!modelText)
      const dash = open && s ? statsSvg(s, { width: Math.round(e.props.bodyColumns * 7.6), height: 196 }) : null
      return (
        <Box flexDirection="column" rowGap={1}>
          {dash && (
            <Box flexDirection="row" width="100%" justifyContent="space-between" alignItems="center">
              <Svg key="dash" source={dash.heat} width={dash.heatW} height={dash.H} alt={`Aktivität: ${s?.activeDays ?? 0} aktive Tage`} isInteractive />
              <Svg key="sep1" source={dash.sep} width={1} height={dash.H - 20} alt="" />
              <Svg key="dash-mid" source={dash.mid} width={dash.midW} height={dash.H} alt={`Deine Stats: ${summary}`} />
              <Svg key="sep2" source={dash.sep} width={1} height={dash.H - 20} alt="" />
              <Svg key="dash-tok" source={dash.tok} width={dash.tokW} height={dash.H} alt="Tokens nach Art und Modell" />
            </Box>
          )}
          <Box flexDirection="row" width="100%" justifyContent="space-between" alignItems="center" flexWrap="nowrap">
          <Box flexDirection="row" columnGap={2} alignItems="center" flexWrap="nowrap">
            <Svg key="rings" source={ring.svg} width={ring.W} height={ring.H} alt={rings(l).map(g => g.tip).join(' · ')} isInteractive />
            <Text color={cacheColor}>{`${left > 0 ? '●' : '○'} ${cacheText}`}</Text>
            {fit.tokens && <Text bold>{tokText}</Text>}
            {fit.spark && s && <Svg key="spark" source={sparkSvg(s)} width={84} height={18} alt="Aktivität der letzten 14 Tage" />}
            {fit.model && <Text dimColor>{modelText}</Text>}
            {!s && st !== 'ready' && <Text dimColor>{summary}</Text>}
            {noteText}
          </Box>
          {/* rechts fest: „Details“ und „Weniger“ liegen an derselben Stelle */}
          <Box flexDirection="row" columnGap={2} alignItems="center" flexShrink={0}>
            {masterBtn}
            {undoBtn}
            {toggle}
          </Box>
          </Box>
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {open && s && Details({ ui, s, columns: e.props.bodyColumns, roomy: e.props.maxRows > 10 })}
        <Box flexDirection="row" width="100%" justifyContent="space-between" alignItems="center">
        <Box flexDirection="row" columnGap={2} alignItems="center" flexWrap="wrap" flexShrink={1}>
          {rings(l).map(g => (
            <Text key={g.key}>
              <Text color={ringColor(g.p)}>{ringGlyph(g.p)}</Text>
              <Text dimColor>{` ${g.label} `}</Text>
              <Text bold>{pct(g.p)}</Text>
            </Text>
          ))}
          <Text color={cacheColor}>{cacheText}</Text>
          {!open && <Text dimColor>{summary}</Text>}
          {noteText}
        </Box>
        <Box flexDirection="row" columnGap={1} alignItems="center" flexShrink={0}>
          {masterBtn}
          {undoBtn}
          {toggle}
        </Box>
        </Box>
      </Box>
    )
  })
}
