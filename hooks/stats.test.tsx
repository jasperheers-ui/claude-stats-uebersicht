import { expect, test } from 'claude-code/testing'

const ROOT = 'C:/home/.claude/projects'
const now = new Date()
const iso = (daysAgo: number, hour: number) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, 0, 0).toISOString()

const row = (type: string, ts: string, extra: object = {}) => JSON.stringify({ type, timestamp: ts, ...extra })
const reply = (ts: string, id: string, inp: number, out: number, model = 'claude-opus-5-5', cr = 0) =>
  row('assistant', ts, { requestId: 'r' + id, message: { id, model, usage: { input_tokens: inp, output_tokens: out, cache_read_input_tokens: cr } } })
const human = (ts: string) => row('user', ts, { origin: { kind: 'human' }, message: { role: 'user', content: 'hi' } })
const lines = (...l: string[]) => l.join('\n') + '\n'

const BASE: Record<string, string> = {
  [`${ROOT}/p/a.jsonl`]: lines(
    human(iso(1, 10)),
    reply(iso(1, 10), 'm1', 100, 50, 'claude-opus-5-5', 1000),
    reply(iso(1, 10), 'm1', 100, 50, 'claude-opus-5-5', 1000), // doppelt (Streaming), Tokens zählen einmal
    human(iso(1, 12)),
    reply(iso(1, 12), 'm2', 10, 40),
  ),
  [`${ROOT}/p/b.jsonl`]: lines(human(iso(0, 9)), reply(iso(0, 9), 'm3', 1000, 0, 'claude-haiku-5-5')),
  [`${ROOT}/p/b/subagents/agent-x.jsonl`]: lines(reply(iso(5, 9), 'm4', 5, 5)),
  // von einer anderen Session gestartet: zählt nicht
  [`${ROOT}/p/c.jsonl`]: lines(row('user', iso(3, 9), { message: { role: 'user', content: 'Task' } }), reply(iso(3, 9), 'm5', 9999, 0)),
}

const norm = (p: string) => p.replace(/\\/g, '/')
const bytes = (s: string) => new TextEncoder().encode(s)
const name = (p: string) => p.slice(p.lastIndexOf('/') + 1)

function serve(on: any, files: Record<string, string>) {
  const store: Record<string, unknown> = {}
  on('command.register', () => ({ value: { command: 'stats-uebersicht' } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.info', () => ({ value: { transcriptPath: `${ROOT}/p/b.jsonl` } as any }))
  on('store.get', (_: any, e: any) => ({ value: store[e.key] }))
  on('store.set', (_: any, e: any) => {
    store[e.key] = e.value
    return { value: undefined }
  })
  on('store.delete', () => ({ value: undefined }))
  on('fs.list', (_: any, e: any) => {
    const dir = norm(e.path)
    if (dir === ROOT) return { value: [{ name: 'p', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }
    const value: any[] = []
    const dirs = new Set<string>()
    for (const [path, text] of Object.entries(files)) {
      if (path.startsWith(dir + '/')) {
        const rest = path.slice(dir.length + 1)
        if (!rest.includes('/')) value.push({ name: name(path), kind: 'file', size: bytes(text).length, mtimeMs: 0, isLink: false })
        else dirs.add(rest.split('/')[0]!)
      }
    }
    for (const d of dirs) value.push({ name: d, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
    return { value }
  })
  on('fs.read', (_: any, e: any) => {
    const all = bytes(files[norm(e.path)] ?? '')
    const part = all.subarray(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? all.length))
    let bin = ''
    for (const b of part) bin += String.fromCharCode(b)
    return { value: { base64: btoa(bin) } }
  })
}

const BAND = (surface: 'terminal' | 'desktop', bodyColumns = 120) =>
  ({
    plugin: 'stats-uebersicht',
    component: 'AbovePrompt',
    surface,
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 40, bodyColumns, scroll: { offset: 0, bodyRows: 40 }, view: {} },
  }) as const

// alle Grafiken, die gerade zu sehen sind (eingeklappt: Mini-Verlauf, aufgeklappt: Übersicht)
const svgOf = async (ui: any) => {
  const all: any[] = await ui.findAll({ type: 'Svg' } as any)
  return all.map(one => (one?.props?.source as string | undefined) ?? '').join('\n')
}

test('Terminal: Band zählt wie die App und klappt mit „Details“ nach oben auf', async ($, on) => {
  serve(on, BASE)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND('terminal'))
  const line = await ui.find({ type: 'Text', text: /Tokens ·/ })
  // Eingabe 1115 + Ausgabe 95 + Cache 1000 = 2210; c.jsonl zählt nicht; Aktivität nur Haupt-Sessions
  expect(line?.text).toContain('2,2k Tokens')
  expect(line?.text).toContain('2 Sessions')
  expect(line?.text).toContain('Serie 2')
  expect(line?.text).toContain('2 aktive Tage')
  expect(line?.text).toContain('Opus 5.5')
  await ui.press({ key: 'toggle' })
  expect((await ui.find({ type: 'Text', text: /^Cache-Lesen$/ }))?.text).toBe('Cache-Lesen')
  expect((await ui.find({ type: 'Text', text: /^Mo ■/ }))?.text).toContain('■')
  expect(await ui.find({ type: 'Text', text: /Tokens ·/ })).toBeFalsy()
  await ui.press({ key: 'toggle' })
  expect(await ui.find({ type: 'Text', text: /^Cache-Lesen$/ })).toBeFalsy()
  await ui.unmount()
})

test('Desktop: Grafik mit Heatmap, großer Zahl und Token-Balken', async ($, on) => {
  serve(on, BASE)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(BAND('desktop', 104))
  // eingeklappt: Zahl, Serie, Mini-Verlauf
  expect((await ui.find({ type: 'Text', text: /Tokens$/ }))?.text).toBe('2,2k Tokens')
  expect((await ui.find({ type: 'Text', text: /Serie$/ }))?.text).toContain('2 Tage')
  expect(await svgOf(ui)).toContain('width="84"')

  await ui.press({ key: 'toggle' })
  const dash = await svgOf(ui)
  expect(dash).toContain('>2,2k<')
  expect(dash).toContain('Cache-Lesen')
  expect(dash).toContain('>1,0k<')
  expect(dash).toContain('Sessions')
  expect(dash).toContain('Nachrichten</title>')
  expect(dash).toContain('meist aktiv')
  // Haiku hat 1000 von 2210 Tokens (45 %) und bleibt sichtbar
  expect(dash).toContain('Haiku 5.5')
  // fünf Teile (Heatmap | Linie | Kennzahlen | Linie | Tokens), zusammen nicht breiter als das Band
  const widths = [...dash.matchAll(/<svg [^>]*width="(\d+)"/g)].map(m => Number(m[1]))
  expect(widths).toHaveLength(5)
  expect(widths.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(104 * 7.6)
  await ui.press({ key: 'toggle' })
  expect(await svgOf(ui)).toContain('width="84"')
  await ui.unmount()
})

test('volle Heatmap (30 Wochen, wechselnde Aktivität) passt ins Band', async ($, on) => {
  const many: string[] = []
  for (let d = 0; d < 210; d++) {
    many.push(human(iso(d, 10)))
    for (let k = 0; k < (d % 2 ? 1 : (d % 7) * 5); k++) many.push(reply(iso(d, 10), `x${d}-${k}`, 1, 1))
  }
  serve(on, { [`${ROOT}/p/z.jsonl`]: lines(...many), [`${ROOT}/p/b.jsonl`]: lines(human(iso(0, 9))) })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const t = await $.ui.mount(BAND('terminal', 200))
  await t.press({ key: 'toggle' })
  expect((await t.find({ type: 'Text', text: /^Mo ■/ }))?.text).toContain('■')
  expect((await t.find({ type: 'Text', text: /^210\/210$/ }))?.text).toBe('210/210')
  await t.unmount()

  const d = await $.ui.mount(BAND('desktop', 200))
  const dash = await svgOf(d)
  expect(dash).toContain('210/210')
  expect(dash.length).toBeLessThan(131072)
  await d.unmount()
})

test('schmales Terminal-Band: Tokens-Spalte fällt weg', async ($, on) => {
  serve(on, BASE)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(BAND('terminal', 60))
  await ui.press({ key: 'toggle' })
  expect((await ui.find({ type: 'Text', text: /^Mo ■/ }))?.text).toContain('■')
  expect((await ui.find({ type: 'Text', text: /^Sessions$/ }))?.text).toBe('Sessions')
  expect(await ui.find({ type: 'Text', text: /^Cache-Lesen$/ })).toBeFalsy()
  await ui.unmount()
})

test('Modelle unter 1 % werden ausgeblendet', async ($, on) => {
  serve(on, {
    [`${ROOT}/p/a.jsonl`]: lines(human(iso(0, 9)), reply(iso(0, 9), 'big', 100000, 0), reply(iso(0, 9), 'tiny', 5, 5, 'claude-haiku-5-5')),
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const d = await $.ui.mount(BAND('desktop', 104))
  await d.press({ key: 'toggle' })
  const dash = await svgOf(d)
  expect(dash).toContain('Opus 5.5')
  expect(dash).not.toContain('Haiku 5.5')
  await d.press({ key: 'toggle' })
  await d.unmount()
  const t = await $.ui.mount(BAND('terminal', 200))
  await t.press({ key: 'toggle' })
  expect(await t.find({ type: 'Text', text: /^Haiku 5\.5$/ })).toBeFalsy()
  expect((await t.find({ type: 'Text', text: /^Opus 5\.5$/ }))?.text).toBe('Opus 5.5')
  await t.unmount()
})
