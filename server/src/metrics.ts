/**
 * A small Prometheus registry: counters and gauges, with labels, written out in the
 * text exposition format at /metrics. Enough for the relay's few numbers without a dependency.
 */

type Labels = Record<string, string>;
const key = (labels: Labels) =>
  Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`)
    .join(',');

class Metric {
  readonly values = new Map<string, number>();
  readonly name: string;
  readonly help: string;
  readonly type: 'counter' | 'gauge';
  constructor(name: string, help: string, type: 'counter' | 'gauge') {
    this.name = name;
    this.help = help;
    this.type = type;
  }
  get(labels: Labels = {}): number {
    return this.values.get(key(labels)) ?? 0;
  }
  protected put(labels: Labels, v: number) {
    this.values.set(key(labels), v);
  }
  render(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} ${this.type}`];
    if (this.values.size === 0) lines.push(`${this.name} 0`);
    for (const [k, v] of this.values) lines.push(`${this.name}${k ? `{${k}}` : ''} ${v}`);
    return lines.join('\n');
  }
}

export class Counter extends Metric {
  constructor(name: string, help: string) {
    super(name, help, 'counter');
  }
  inc(by = 1, labels: Labels = {}): void {
    this.put(labels, this.get(labels) + by);
  }
}

export class Gauge extends Metric {
  private readonly read: (() => number) | null;
  constructor(name: string, help: string, read: (() => number) | null = null) {
    super(name, help, 'gauge');
    this.read = read;
  }
  set(v: number, labels: Labels = {}): void {
    this.put(labels, v);
  }
  render(): string {
    if (this.read) this.put({}, this.read());
    return super.render();
  }
}

export class Registry {
  private readonly metrics: Metric[] = [];
  counter(name: string, help: string): Counter {
    const m = new Counter(name, help);
    this.metrics.push(m);
    return m;
  }
  gauge(name: string, help: string, read?: () => number): Gauge {
    const m = new Gauge(name, help, read ?? null);
    this.metrics.push(m);
    return m;
  }
  render(): string {
    return this.metrics.map((m) => m.render()).join('\n') + '\n';
  }
}
