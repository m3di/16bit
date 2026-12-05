// A small in-process metrics registry, rendered in the Prometheus text format (0.0.4) at
// `GET /metrics` (M7-03). Counters and histograms are kept per API process; gauges are read
// when scraped. Label values come only from bounded sets (route patterns, methods, statuses,
// tool names), never from IDs, paths or anything a client chose, so the series stay few.

type Labels = Readonly<Record<string, string>>

/** Escapes a label value: backslash, double quote and newline (the text format's rules). */
function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function formatLabels(names: readonly string[], values: readonly string[]): string {
  if (names.length === 0) return ''
  const parts = names.map((n, i) => `${n}="${escapeLabel(values[i] ?? '')}"`)
  return `{${parts.join(',')}}`
}

function formatValue(value: number): string {
  if (Number.isNaN(value)) return 'NaN'
  if (value === Infinity) return '+Inf'
  if (value === -Infinity) return '-Inf'
  return String(value)
}

function labelValues(names: readonly string[], labels: Labels): string[] {
  return names.map((n) => labels[n] ?? '')
}

interface Metric {
  render(): string[]
}

export class Counter implements Metric {
  readonly name: string
  readonly help: string
  readonly labelNames: readonly string[]
  readonly #values = new Map<string, { labels: string[]; value: number }>()

  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    this.name = name
    this.help = help
    this.labelNames = labelNames
  }

  inc(labels: Labels = {}, by = 1): void {
    const values = labelValues(this.labelNames, labels)
    const key = JSON.stringify(values)
    const entry = this.#values.get(key)
    if (entry) entry.value += by
    else this.#values.set(key, { labels: values, value: by })
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`]
    for (const { labels, value } of this.#values.values()) {
      lines.push(`${this.name}${formatLabels(this.labelNames, labels)} ${formatValue(value)}`)
    }
    return lines
  }
}

/** Request durations in seconds: from 5 ms, past D83's 5 s deadline. */
export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]

export class Histogram implements Metric {
  readonly name: string
  readonly help: string
  readonly labelNames: readonly string[]
  readonly buckets: readonly number[]
  readonly #series = new Map<
    string,
    { labels: string[]; counts: number[]; sum: number; count: number }
  >()

  constructor(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    buckets: readonly number[] = DURATION_BUCKETS,
  ) {
    this.name = name
    this.help = help
    this.labelNames = labelNames
    this.buckets = buckets
  }

  observe(labels: Labels, value: number): void {
    const values = labelValues(this.labelNames, labels)
    const key = JSON.stringify(values)
    let series = this.#series.get(key)
    if (!series) {
      series = { labels: values, counts: this.buckets.map(() => 0), sum: 0, count: 0 }
      this.#series.set(key, series)
    }
    for (let i = 0; i < this.buckets.length; i++) {
      if (value <= (this.buckets[i] ?? Infinity)) series.counts[i] = (series.counts[i] ?? 0) + 1
    }
    series.sum += value
    series.count += 1
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`]
    const names = [...this.labelNames, 'le']
    for (const { labels, counts, sum, count } of this.#series.values()) {
      this.buckets.forEach((le, i) => {
        const l = formatLabels(names, [...labels, formatValue(le)])
        lines.push(`${this.name}_bucket${l} ${formatValue(counts[i] ?? 0)}`)
      })
      lines.push(`${this.name}_bucket${formatLabels(names, [...labels, '+Inf'])} ${String(count)}`)
      const plain = formatLabels(this.labelNames, labels)
      lines.push(`${this.name}_sum${plain} ${formatValue(sum)}`)
      lines.push(`${this.name}_count${plain} ${String(count)}`)
    }
    return lines
  }
}

/** A gauge read when scraped. `read` returns one value per label set; none renders no samples. */
export class Gauge implements Metric {
  readonly name: string
  readonly help: string
  readonly labelNames: readonly string[]
  readonly read: () => ReadonlyArray<{ labels?: Labels; value: number }>

  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    read: () => ReadonlyArray<{ labels?: Labels; value: number }>,
  ) {
    this.name = name
    this.help = help
    this.labelNames = labelNames
    this.read = read
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`]
    for (const { labels = {}, value } of this.read()) {
      const l = formatLabels(this.labelNames, labelValues(this.labelNames, labels))
      lines.push(`${this.name}${l} ${formatValue(value)}`)
    }
    return lines
  }
}

export class Registry {
  readonly #metrics = new Map<string, Metric>()

  #add<M extends Metric & { name: string }>(metric: M): M {
    if (this.#metrics.has(metric.name)) throw new Error(`metric ${metric.name} registered twice`)
    this.#metrics.set(metric.name, metric)
    return metric
  }

  counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
    return this.#add(new Counter(name, help, labelNames))
  }

  histogram(name: string, help: string, labelNames: readonly string[] = []): Histogram {
    return this.#add(new Histogram(name, help, labelNames))
  }

  gauge(
    name: string,
    help: string,
    labelNames: readonly string[],
    read: () => ReadonlyArray<{ labels?: Labels; value: number }>,
  ): Gauge {
    return this.#add(new Gauge(name, help, labelNames, read))
  }

  /** The whole registry in the text format, ending with a newline. */
  render(): string {
    const lines: string[] = []
    for (const metric of this.#metrics.values()) lines.push(...metric.render())
    return `${lines.join('\n')}\n`
  }
}

/** The `Content-Type` of the text format. */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'
