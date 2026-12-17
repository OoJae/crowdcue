import type { LogFields, Logger } from "./log.js";

/**
 * Warnings an operator should hear about straight away, not find in the log later: each one means
 * viewers or streamers are, or soon will be, held up. Matched against the start of the message.
 */
export const ALERT_WARNINGS = [
  "the hub still can't route to a streamer", // hub.ts checkRoute: dropped a streamer's node
  "the hub's wallet has fewer free cells", // accepts held back
  "treasury: the treasury can't spare", // the hub's cells can't be topped up
  "treasury: couldn't pay the hub's cells",
  "couldn't top up the hub's channel to a streamer",
  "the hub's channel to this streamer is running low, but its node can't accept another",
  "the watchtower's health didn't answer",
  "a viewer's channel has gone unused past the force-close age, but with no watchtower",
];

export interface AlertConfig {
  /** A webhook that takes a JSON POST: Discord (`content`), Slack (`text`) and ntfy-style endpoints all read this body. */
  webhookUrl: string;
  /** The same alert (level and message) at most once in this long; repeats are counted and reported with the next one. */
  minIntervalMs: number;
  /** At most this many posts an hour, whatever they are. */
  maxPerHour: number;
  /** Names this relay in each alert, e.g. "testnet hub". */
  name: string;
}

const MAX_TEXT = 1800;

/**
 * Wraps a logger: errors, anomalies and the warnings in ALERT_WARNINGS are also posted to the
 * operator's webhook, at most once per `minIntervalMs` for the same message and `maxPerHour` in
 * all. The webhook is the operator's own; what goes there is what the log says, cut short.
 */
export function alertingLogger(inner: Logger, config: AlertConfig, opts: { fetch?: typeof fetch; now?: () => number } = {}): Logger & { alertStats(): AlertStats } {
  const post = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const last = new Map<string, { at: number; repeats: number }>();
  const hour: number[] = [];
  const stats: AlertStats = { sent: 0, suppressed: 0, failed: 0, lastError: null };

  const send = (level: "error" | "anomaly" | "warn", msg: string, fields?: LogFields) => {
    const t = now();
    const key = `${level} ${msg}`;
    const seen = last.get(key);
    if (seen && t - seen.at < config.minIntervalMs) {
      seen.repeats++;
      stats.suppressed++;
      return;
    }
    while (hour.length && t - hour[0]! > 3_600_000) hour.shift();
    if (hour.length >= config.maxPerHour) {
      stats.suppressed++;
      return;
    }
    hour.push(t);
    const repeats = seen?.repeats ?? 0;
    last.set(key, { at: t, repeats: 0 });
    const head = `[${config.name}] ${level === "anomaly" ? "ANOMALY" : level === "error" ? "Error" : "Warning"}: ${msg}`;
    const detail = fields && Object.keys(fields).length ? `\n${JSON.stringify(fields, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Error ? v.message : v))}` : "";
    const more = repeats ? `\n(${repeats} more like it since the last alert)` : "";
    let text = `${head}${more}${detail}`;
    if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT - 1)}…`;
    void post(config.webhookUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(10_000) })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        stats.sent++;
      })
      .catch((e: unknown) => {
        stats.failed++;
        const message = e instanceof Error ? e.message : String(e);
        // Info, not warn: a webhook that is down must not raise alerts about itself.
        if (stats.lastError !== message) inner.info("couldn't post an alert to the operator's webhook", { error: message });
        stats.lastError = message;
      });
  };

  return {
    info: (msg, f) => inner.info(msg, f),
    warn: (msg, f) => {
      inner.warn(msg, f);
      if (ALERT_WARNINGS.some((w) => msg.startsWith(w))) send("warn", msg, f);
    },
    error: (msg, f) => {
      inner.error(msg, f);
      send("error", msg, f);
    },
    anomaly: (kind, f) => {
      inner.anomaly(kind, f);
      send("anomaly", kind, f);
    },
    alertStats: () => ({ ...stats }),
  };
}

export interface AlertStats {
  sent: number;
  suppressed: number;
  failed: number;
  lastError: string | null;
}
