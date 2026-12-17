/**
 * The effect editor (the owner only): the whole list as a draft, saved at once. Each kind of effect
 * has a form, offering VTube Studio's hotkeys, expressions, items and presets and the game's
 * actions as the overlay reports them; combos and song lists, and anything else, are edited as JSON.
 */
import { type Effect, type EffectTarget, MAX_EFFECTS } from "@crowdcue/protocol";
import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { amount, parseAmount } from "../format.js";
import { useNow } from "../hooks.js";
import type { Live, StudioSession, StudioState } from "../session.js";
import { TestButton, testClass, testText } from "./live.js";

type P = { s: StudioState; session: StudioSession };
type Kind = EffectTarget["kind"];

/** One effect as the editor holds it. */
export interface Card {
  /** Stable while the editor is open. */
  key: number;
  effect: Effect;
  /** The price as typed, in the unit. */
  price: string;
  /** The id it was saved under; null until it is saved (its id then follows its name). */
  savedId: string | null;
  /** The JSON being edited, while the card is in JSON mode. */
  json: string | null;
  jsonError: string | null;
  open: boolean;
}

export const KINDS: Array<{ kind: Kind; label: string }> = [
  { kind: "vts.hotkey", label: "VTube Studio: a hotkey" },
  { kind: "vts.expression", label: "VTube Studio: an expression, for a while" },
  { kind: "vts.item", label: "VTube Studio: throw an item at the model" },
  { kind: "vts.tint", label: "VTube Studio: tint the model, for a while" },
  { kind: "vts.postprocessing", label: "VTube Studio: a post-processing preset, for a while" },
  { kind: "vts.parameter", label: "VTube Studio: move the model (a nod, a headbang, a bounce)" },
  { kind: "obs.filter", label: "OBS: a filter on, for a while" },
  { kind: "obs.source", label: "OBS: show a source, for a while" },
  { kind: "obs.scene", label: "OBS: switch scene, for a while" },
  { kind: "obs.media", label: "OBS: play a media source" },
  { kind: "game.action", label: "Game: an action" },
  { kind: "streamerbot.action", label: "Streamer.bot: run an action (VNyan, Warudo, sounds, anything it drives)" },
  { kind: "overlay.tts", label: "Read the viewer's message aloud" },
  { kind: "overlay.alert", label: "Only the on-screen alert" },
  { kind: "combo", label: "Several at once (as JSON)" },
  { kind: "overlay.track", label: "Song requests (as JSON)" },
];

/** A kind's target with its defaults, and the names left for the streamer to fill in. */
export function defaultTarget(kind: Kind): EffectTarget {
  switch (kind) {
    case "vts.hotkey":
      return { kind, hotkeyName: "" };
    case "vts.expression":
      return { kind, expressionFile: "", durationMs: 5000, fadeTime: 0.25 };
    case "vts.item":
      return { kind, fileName: "", size: 0.25, durationMs: 3000, order: 10, knock: 12 };
    case "vts.tint":
      return { kind, color: "#ff3355", alpha: 255, mix: 1, durationMs: 5000 };
    case "vts.postprocessing":
      return { kind, preset: "", fadeTime: 0.5, durationMs: 8000 };
    case "vts.parameter":
      return { kind, moves: [{ id: "FaceAngleY", value: 20 }], mode: "add", shape: "wave", hz: 2, durationMs: 3000 };
    case "obs.filter":
      return { kind, sourceName: "", filterName: "", durationMs: 5000 };
    case "obs.source":
      return { kind, sourceName: "", durationMs: 5000 };
    case "obs.scene":
      return { kind, sceneName: "", durationMs: 8000 };
    case "obs.media":
      return { kind, inputName: "" };
    case "game.action":
      return { kind, action: "" };
    case "streamerbot.action":
      return { kind, action: "" };
    case "overlay.tts":
      return { kind, rate: 1, pitch: 1, volume: 1, speak: true };
    case "overlay.track":
      return { kind, volume: 0.8 };
    case "combo":
      return { kind, steps: [{ kind: "vts.hotkey", hotkeyName: "" }] };
    case "overlay.alert":
      return { kind };
  }
}

/** The effect with another kind: a message effect gets message settings, a song effect a song list. */
export function withKind(e: Effect, kind: Kind): Effect {
  const { message: _m, request: _r, ...rest } = e;
  const next: Effect = { ...rest, target: defaultTarget(kind) };
  if (kind === "overlay.tts") next.message = { maxChars: 150, review: true, reviewMs: 120_000, turnMs: 600_000 };
  if (kind === "overlay.track") next.request = { review: false, reviewMs: 120_000, turnMs: 1_800_000, tracks: [{ id: "song", title: "A song", file: "song.mp3" }] };
  return next;
}

/** A free effect id from a name: "Hat rain" -> "hat-rain", then "hat-rain-2". */
export function slugId(name: string, taken: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28) || "effect";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** An amount as typed back: "0.105", never "1,000". */
const plain = (v: string, d: number) => {
  try {
    return amount(v, d).replace(/,/g, "");
  } catch {
    return v;
  }
};

/** Empty optional words left out: an emoji, a description, an alert's text, a scene, a voice. */
function clean(e: Effect): Effect {
  const out = { ...e } as Effect & Record<string, unknown>;
  for (const k of ["emoji", "description"] as const) if (out[k] === "") delete out[k];
  if (out.alert && out.alert.text === "") {
    const { text: _t, ...alert } = out.alert;
    out.alert = alert;
  }
  const t = { ...out.target } as Record<string, unknown>;
  for (const k of Object.keys(t)) if (t[k] === "") delete t[k];
  out.target = t as EffectTarget;
  return out;
}

/** What a form left empty, in words: checked before the schema, whose words are a coder's. */
export function formProblems(e: Effect): string[] {
  const t = e.target;
  const p = (what: string) => `effect ${e.id}: ${what}`;
  const out: string[] = [];
  if (!e.name.trim()) out.push(p("give it a name"));
  if (t.kind === "vts.hotkey" && !t.hotkeyId && !t.hotkeyName) out.push(p("pick a VTube Studio hotkey"));
  if (t.kind === "vts.expression" && !t.expressionFile) out.push(p("name the expression file (it ends in .exp3.json)"));
  if (t.kind === "vts.item" && !t.fileName) out.push(p("name the item's file in VTube Studio's Items folder"));
  if (t.kind === "vts.postprocessing" && !t.preset) out.push(p("name the post-processing preset"));
  if (t.kind === "vts.parameter" && t.moves.some((m) => !/^[A-Za-z0-9]{4,32}$/.test(m.id))) out.push(p("name the VTube Studio parameter to move, as VTube Studio lists it (like FaceAngleY)"));
  if (t.kind === "obs.filter" && (!t.sourceName || !t.filterName)) out.push(p("name the OBS source and its filter"));
  if (t.kind === "obs.source" && !t.sourceName) out.push(p("name the OBS source"));
  if (t.kind === "obs.scene" && !t.sceneName) out.push(p("name the OBS scene"));
  if (t.kind === "obs.media" && !t.inputName) out.push(p("name the OBS media source"));
  if (t.kind === "game.action" && !t.action) out.push(p("name the game's action"));
  if (t.kind === "streamerbot.action" && !t.action.trim()) out.push(p("name the Streamer.bot action"));
  return out;
}

/** The cards as a list to save, and what has to be fixed first. */
export function build(cards: Card[], decimals: number, symbol: string): { effects: Effect[]; problems: string[] } {
  const problems: string[] = [];
  const effects = cards.map((c) => {
    const e = clean(c.effect);
    const price = parseAmount(c.price, decimals);
    if (c.json !== null) problems.push(`effect ${e.id}: apply or cancel its JSON first`);
    if (price === null) problems.push(`effect ${e.id}: the price is an amount of ${symbol}, like 0.5`);
    problems.push(...formProblems(c.effect));
    return { ...e, price: price?.toString() ?? e.price };
  });
  return { effects, problems };
}

let nextKey = 1;
export const toCards = (effects: Effect[], decimals: number): Card[] => effects.map((e) => ({ key: nextKey++, effect: e, price: plain(e.price, decimals), savedId: e.id, json: null, jsonError: null, open: false }));

/** JSON with its keys sorted, to compare two effects. */
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>)
            .filter(([, y]) => y !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : x,
  );

/** The problems that name this effect. */
const issuesOf = (issues: string[], id: string, index: number) => issues.filter((i) => i.startsWith(`effect ${id}:`) || i.startsWith(`effect #${index + 1}:`) || i === `duplicate effect id ${id}`);

export function EffectEditor({ s, session, onClose }: P & { onClose: () => void }) {
  const live = s.live!;
  const { decimals: d, symbol } = live.unit;
  const doc = s.effects;
  const [cards, setCards] = useState<Card[] | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    void session.loadEffects().then((ok) => setLoadFailed(!ok));
    return () => session.clearEffectIssues();
  }, [session]);
  // Loaded or saved: the draft starts again from what the agent has.
  useEffect(() => {
    if (!doc) return;
    setCards(toCards(doc.effects, d));
    setProblems([]);
  }, [doc, d]);

  const saved = useMemo(() => new Map((doc?.effects ?? []).map((e) => [e.id, stable(e)])), [doc]);
  const issues = [...problems, ...(s.effectIssues ?? [])];
  // The agent's issues open the cards they name.
  useEffect(() => {
    if (!s.effectIssues?.length) return;
    setCards((cs) => cs && cs.map((c, i) => (issuesOf(s.effectIssues!, c.effect.id, i).length ? { ...c, open: true } : c)));
  }, [s.effectIssues]);

  if (loadFailed && !doc)
    return (
      <section class="panel editor" data-panel="editor">
        <h2>Edit effects</h2>
        <p class="notice bad">Your agent didn't give the effects. Reload the page, or check the agent is running.</p>
        <button type="button" class="btn small" onClick={onClose} data-action="close-editor">
          Back to live
        </button>
      </section>
    );
  if (!doc || !cards)
    return (
      <section class="panel editor" data-panel="editor">
        <p class="empty">Loading your effects…</p>
      </section>
    );

  const effectOf = (c: Card) => {
    const e = clean(c.effect);
    const p = parseAmount(c.price, d);
    return { ...e, price: p?.toString() ?? c.price };
  };
  const changed = (c: Card) => c.savedId === null || saved.get(c.savedId) !== stable(effectOf(c));
  const dirty = cards.length !== doc.effects.length || cards.some((c, i) => c.savedId !== doc.effects[i]?.id || changed(c));

  const update = (key: number, fn: (c: Card) => Card) => setCards((cs) => cs && cs.map((c) => (c.key === key ? fn(c) : c)));
  const move = (key: number, by: -1 | 1) =>
    setCards((cs) => {
      if (!cs) return cs;
      const i = cs.findIndex((c) => c.key === key);
      const j = i + by;
      if (i < 0 || j < 0 || j >= cs.length) return cs;
      const next = [...cs];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });
  const remove = (key: number) => setCards((cs) => cs && cs.filter((c) => c.key !== key));
  const add = () =>
    setCards((cs) => {
      if (!cs) return cs;
      const id = slugId("New effect", new Set(cs.map((c) => c.effect.id)));
      const one = 10n ** BigInt(d);
      const effect: Effect = { id, name: "New effect", price: (one / 10n || 1n).toString(), cooldownMs: 0, target: { kind: "overlay.alert" }, alert: { durationMs: 4000 } };
      return [...cs, { key: nextKey++, effect, price: plain(effect.price, d), savedId: null, json: null, jsonError: null, open: true }];
    });

  const save = async () => {
    const built = build(cards, d, symbol);
    setProblems(built.problems);
    if (built.problems.length) {
      setCards(cards.map((c, i) => (issuesOf(built.problems, c.effect.id, i).length ? { ...c, open: true } : c)));
      return;
    }
    await session.saveEffects(built.effects);
  };
  const discard = () => {
    setCards(toCards(doc.effects, d));
    setProblems([]);
    session.clearEffectIssues();
  };
  const leave = () => {
    if (dirty && !confirm("Leave the editor? Your changes aren't saved.")) return;
    onClose();
  };
  const reset = () => {
    if (!confirm("Go back to the effects in your agent's config file? The list saved from here is deleted.")) return;
    void session.resetEffects();
  };
  const changedCount = cards.filter(changed).length + doc.effects.filter((e) => !cards.some((c) => c.savedId === e.id)).length;

  return (
    <section class="panel editor" aria-labelledby="editor-h" data-panel="editor" data-source={doc.source}>
      <div class="editor-head">
        <div>
          <h2 id="editor-h">Edit effects</h2>
          <p class="fine" data-effects-source>
            {doc.source === "studio" ? "Saved from here: your agent uses this list over its config file's." : "From your agent's config file. Once you save here, your agent keeps this list over the file's."}
          </p>
        </div>
        <div class="row">
          <button type="button" class="btn small quiet" onClick={leave} data-action="close-editor">
            Back to live
          </button>
          {doc.source === "studio" && (
            <button type="button" class="btn small quiet" disabled={!!s.busy} onClick={reset} data-action="reset-effects">
              Use the config file's
            </button>
          )}
          {dirty && (
            <button type="button" class="btn small" onClick={discard} data-action="discard-effects">
              Discard changes
            </button>
          )}
          <button type="button" class="btn primary" disabled={!dirty || !!s.busy} onClick={() => void save()} data-action="save-effects">
            {s.busy === "effects" ? "Saving…" : dirty ? `Save and apply${changedCount ? ` · ${changedCount} changed` : ""}` : "Saved"}
          </button>
        </div>
      </div>
      <p class="fine">Saving applies at once: the overlay and every viewer's page get the new list. Nobody pays a price they didn't see: a page still showing an old price is asked to look again. A tap already paid for an effect you remove is released, not charged.</p>
      {issues.length > 0 && (
        <div class="notice bad" role="alert" data-effect-issues>
          <div>
            <strong>Not saved yet. Fix these first:</strong>
            <ul class="issues">
              {issues.map((i) => (
                <li key={i}>{i}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
      <ol class="ecards">
        {cards.map((c, i) => (
          <EffectCard
            key={c.key}
            card={c}
            index={i}
            count={cards.length}
            s={s}
            session={session}
            live={live}
            musicDir={doc.musicDir}
            issues={issuesOf(issues, c.effect.id, i)}
            changed={changed(c)}
            taken={new Set(cards.filter((x) => x.key !== c.key).map((x) => x.effect.id))}
            update={(fn) => update(c.key, fn)}
            move={(by) => move(c.key, by)}
            remove={() => remove(c.key)}
          />
        ))}
      </ol>
      <div class="row">
        <button type="button" class="btn" disabled={cards.length >= MAX_EFFECTS} onClick={add} data-action="add-effect">
          Add an effect
        </button>
        {cards.length >= MAX_EFFECTS && <span class="fine">{MAX_EFFECTS} effects at most.</span>}
      </div>
    </section>
  );
}

function Field({ label, hint, narrow, children }: { label: string; hint?: string; narrow?: boolean; children: ComponentChildren }) {
  return (
    <label class={`field ${narrow ? "narrow" : ""}`}>
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

/**
 * A number typed as text, so "1." and "" can be typed on the way: `scale` 1000 shows milliseconds
 * as seconds. Something that isn't a number is passed on as NaN, which the check names.
 */
function NumField({ label, value, scale = 1, onChange, hint, input }: { label: string; value: number | undefined; scale?: number; onChange: (v: number) => void; hint?: string; input?: string }) {
  const shown = value === undefined || Number.isNaN(value) ? "" : String(value / scale);
  const [text, setText] = useState(shown);
  useEffect(() => {
    if (Math.round(Number(text) * scale) !== value) setText(shown);
  }, [value]);
  return (
    <Field label={label} hint={hint} narrow>
      <input
        inputMode="decimal"
        value={text}
        data-input={input}
        onInput={(e) => {
          const t = (e.target as HTMLInputElement).value;
          setText(t);
          onChange(t.trim() === "" ? Number.NaN : scale === 1 ? Number(t) : Math.round(Number(t) * scale));
        }}
      />
    </Field>
  );
}

function Options({ id, values }: { id: string; values: Array<string | { value: string; label?: string }> | undefined }) {
  if (!values?.length) return null;
  return (
    <datalist id={id}>
      {values.map((v) => {
        const o = typeof v === "string" ? { value: v } : v;
        return <option key={o.value} value={o.value} label={o.label} />;
      })}
    </datalist>
  );
}

function EffectCard(props: P & { card: Card; index: number; count: number; live: Live; musicDir: boolean; issues: string[]; changed: boolean; taken: Set<string>; update: (fn: (c: Card) => Card) => void; move: (by: -1 | 1) => void; remove: () => void }) {
  const { s, session, card, index, count, live, musicDir, issues, changed, taken, update, move, remove } = props;
  const now = useNow(5000);
  const e = card.effect;
  const { decimals: d, symbol } = live.unit;
  const kind = e.target.kind;
  const setEffect = (patch: Partial<Effect>) => update((c) => ({ ...c, effect: { ...c.effect, ...patch } }));
  const setTarget = (target: EffectTarget) => setEffect({ target });
  const setName = (name: string) => update((c) => ({ ...c, effect: { ...c.effect, name, ...(c.savedId === null ? { id: slugId(name, taken) } : {}) } }));
  const editJson = () => update((c) => ({ ...c, json: JSON.stringify(clean(c.effect), null, 2), jsonError: null, open: true }));
  const applyJson = () =>
    update((c) => {
      try {
        const v = JSON.parse(c.json ?? "") as unknown;
        if (!v || typeof v !== "object" || Array.isArray(v)) return { ...c, jsonError: "That isn't one effect: it should start with {." };
        const next = v as Effect;
        return { ...c, effect: next, price: typeof next.price === "string" && /^\d+$/.test(next.price) ? plain(next.price, d) : String(next.price ?? ""), json: null, jsonError: null };
      } catch (err) {
        return { ...c, jsonError: `That isn't JSON: ${err instanceof Error ? err.message : String(err)}` };
      }
    });
  const test = card.savedId ? s.tests[card.savedId] : undefined;
  const testLine = testText(test, now);
  const label = KINDS.find((k) => k.kind === kind)?.label ?? kind;

  return (
    <li class={`ecard ${issues.length ? "has-issues" : ""}`} data-ecard={e.id}>
      <details open={card.open} onToggle={(ev) => update((c) => ({ ...c, open: (ev.target as HTMLDetailsElement).open }))}>
        <summary>
          <span class="ecard-name">
            {e.emoji ? `${e.emoji} ` : ""}
            {e.name || "Unnamed"}
          </span>
          <span class="muted">
            {card.price || "?"} {symbol} · {label}
          </span>
          {card.savedId === null ? <span class="tag">new</span> : changed ? <span class="tag">changed</span> : null}
          {issues.length > 0 && <span class="tag bad">{issues.length} to fix</span>}
        </summary>
        <div class="ecard-body">
          {issues.length > 0 && (
            <ul class="issues bad">
              {issues.map((i) => (
                <li key={i}>{i.replace(/^effect [^:]+: /, "")}</li>
              ))}
            </ul>
          )}
          <div class="row">
            <Field label="Emoji" narrow>
              <input value={e.emoji ?? ""} maxLength={8} onInput={(ev) => setEffect({ emoji: (ev.target as HTMLInputElement).value })} data-input="effect-emoji" />
            </Field>
            <Field label="Name">
              <input value={e.name} maxLength={40} onInput={(ev) => setName((ev.target as HTMLInputElement).value)} data-input="effect-name" />
            </Field>
            <Field label={`Price (${symbol})`} narrow>
              <input inputMode="decimal" value={card.price} onInput={(ev) => update((c) => ({ ...c, price: (ev.target as HTMLInputElement).value }))} data-input="effect-price" />
            </Field>
            <NumField label="Cooldown (s)" value={e.cooldownMs} scale={1000} onChange={(v) => setEffect({ cooldownMs: v })} input="effect-cooldown" />
          </div>
          <div class="row">
            <NumField
              label="Each viewer, at most (times)"
              hint="Blank: no limit per viewer"
              value={e.viewerLimit?.count}
              onChange={(v) => setEffect({ viewerLimit: Number.isNaN(v) || v <= 0 ? undefined : { count: v, windowMs: e.viewerLimit?.windowMs ?? 600_000 } })}
              input="effect-viewer-count"
            />
            {e.viewerLimit && <NumField label="… in any (minutes)" value={e.viewerLimit.windowMs} scale={60_000} onChange={(v) => setEffect({ viewerLimit: { count: e.viewerLimit!.count, windowMs: v } })} input="effect-viewer-window" />}
          </div>
          <Field label="Description, under the name on viewers' pages">
            <input value={e.description ?? ""} maxLength={140} onInput={(ev) => setEffect({ description: (ev.target as HTMLInputElement).value })} data-input="effect-description" />
          </Field>
          <Field label="What it does">
            <select value={kind} disabled={card.json !== null} onChange={(ev) => update((c) => ({ ...c, effect: withKind(c.effect, (ev.target as HTMLSelectElement).value as Kind) }))} data-input="effect-kind">
              {KINDS.map((k) => (
                <option key={k.kind} value={k.kind} disabled={k.kind === "overlay.track" && !musicDir && kind !== "overlay.track"}>
                  {k.label}
                  {k.kind === "overlay.track" && !musicDir ? " (needs a music folder in the agent's config)" : ""}
                </option>
              ))}
            </select>
          </Field>
          {card.json !== null ? (
            <div class="stack">
              <label class="field">
                <span>As JSON, as in the agent's config file (the price is in the smallest unit)</span>
                <textarea class="mono json" rows={Math.min(24, card.json.split("\n").length + 1)} value={card.json} onInput={(ev) => update((c) => ({ ...c, json: (ev.target as HTMLTextAreaElement).value, jsonError: null }))} data-input="effect-json" spellcheck={false} />
              </label>
              {card.jsonError && (
                <p class="notice bad" role="alert">
                  {card.jsonError}
                </p>
              )}
              <div class="row">
                <button type="button" class="btn small" onClick={applyJson} data-action="apply-json">
                  Apply JSON
                </button>
                <button type="button" class="btn small quiet" onClick={() => update((c) => ({ ...c, json: null, jsonError: null }))} data-action="cancel-json">
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <TargetFields card={card} live={live} setTarget={setTarget} setEffect={setEffect} edit={editJson} />
          )}
          {card.json === null && (
            <fieldset class="alert-fields">
              <legend>On-screen alert</legend>
              <label class="toggle">
                <input type="checkbox" checked={e.alert !== false} onChange={(ev) => setEffect({ alert: (ev.target as HTMLInputElement).checked ? { durationMs: 4000 } : false })} data-input="effect-alert" />
                Show an alert on the overlay when it fires
              </label>
              {e.alert !== false && (
                <div class="row">
                  <Field label="Text">
                    <input value={e.alert.text ?? ""} maxLength={80} placeholder={e.name || "The effect's name"} onInput={(ev) => setEffect({ alert: { ...(e.alert || { durationMs: 4000 }), text: (ev.target as HTMLInputElement).value } })} data-input="effect-alert-text" />
                  </Field>
                  <NumField label="Seconds" value={e.alert.durationMs} scale={1000} onChange={(v) => setEffect({ alert: { ...(e.alert || {}), durationMs: v } })} />
                </div>
              )}
            </fieldset>
          )}
          <div class="row ecard-actions">
            <span class="fine mono" title="How the agent and viewers' pages name this effect">
              id {e.id}
            </span>
            <span class="spacer" />
            <button type="button" class="btn small quiet" disabled={index === 0} onClick={() => move(-1)} aria-label="Move up" data-action="move-up">
              ↑
            </button>
            <button type="button" class="btn small quiet" disabled={index === count - 1} onClick={() => move(1)} aria-label="Move down" data-action="move-down">
              ↓
            </button>
            {card.json === null && (
              <button type="button" class="btn small quiet" onClick={editJson} data-action="edit-json">
                Edit as JSON
              </button>
            )}
            {card.savedId && <TestButton s={s} session={session} id={card.savedId} label={changed ? "Test saved version" : "Test"} />}
            <button type="button" class="btn small quiet danger" disabled={count === 1} title={count === 1 ? "A stream needs at least one effect" : undefined} onClick={remove} data-action="remove-effect">
              Remove
            </button>
          </div>
          {testLine && (
            <p class={`test-line ${testClass(test)}`} role="status" data-test-line>
              {testLine}
            </p>
          )}
        </div>
      </details>
    </li>
  );
}

function TargetFields({ card, live, setTarget, setEffect, edit }: { card: Card; live: Live; setTarget: (t: EffectTarget) => void; setEffect: (p: Partial<Effect>) => void; edit: () => void }) {
  const t = card.effect.target;
  const vts = live.overlay.vts;
  const lid = (n: string) => `ec${card.key}-${n}`;
  const str = (ev: Event) => (ev.target as HTMLInputElement).value;
  const seconds = (v: number, set: (ms: number) => void) => <NumField label="Seconds" value={v} scale={1000} onChange={set} input="target-seconds" />;
  switch (t.kind) {
    case "vts.hotkey": {
      const hotkeys = vts?.hotkeys ?? [];
      if (!hotkeys.length)
        return (
          <Field label="Hotkey name" hint="VTube Studio isn't connected to the overlay, so its hotkeys can't be listed: type the hotkey's name as VTube Studio shows it.">
            <input value={t.hotkeyName ?? t.hotkeyId ?? ""} onInput={(ev) => setTarget({ kind: t.kind, hotkeyName: str(ev) })} data-input="target-hotkey" />
          </Field>
        );
      const cur = hotkeys.find((h) => h.id === t.hotkeyId) ?? hotkeys.find((h) => h.name.toLowerCase() === (t.hotkeyName ?? "").toLowerCase());
      return (
        <Field label="Hotkey" hint={vts?.modelName ? `From ${vts.modelName}, the model loaded now.` : undefined}>
          <select
            value={cur?.id ?? ""}
            onChange={(ev) => {
              const h = hotkeys.find((x) => x.id === (ev.target as HTMLSelectElement).value);
              setTarget(h ? { kind: t.kind, hotkeyId: h.id, hotkeyName: h.name } : { kind: t.kind, hotkeyName: "" });
            }}
            data-input="target-hotkey"
          >
            <option value="">{cur || !(t.hotkeyId || t.hotkeyName) ? "Pick a hotkey" : `${t.hotkeyName ?? t.hotkeyId} (not in the loaded model)`}</option>
            {hotkeys.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </select>
        </Field>
      );
    }
    case "vts.expression":
      return (
        <div class="row">
          <Field label="Expression file" hint={vts?.expressions?.length ? undefined : "Ends in .exp3.json, as VTube Studio lists it."}>
            <input value={t.expressionFile} list={lid("x")} onInput={(ev) => setTarget({ ...t, expressionFile: str(ev) })} data-input="target-expression" />
            <Options id={lid("x")} values={vts?.expressions} />
          </Field>
          {seconds(t.durationMs, (durationMs) => setTarget({ ...t, durationMs }))}
        </div>
      );
    case "vts.item":
      return (
        <div class="row">
          <Field label="Item file, in VTube Studio's Items folder">
            <input value={t.fileName} list={lid("i")} onInput={(ev) => setTarget({ ...t, fileName: str(ev) })} data-input="target-item" />
            <Options id={lid("i")} values={vts?.items} />
          </Field>
          <NumField label="Size (0 to 1)" value={t.size} onChange={(size) => setTarget({ ...t, size })} />
          {seconds(t.durationMs, (durationMs) => setTarget({ ...t, durationMs }))}
        </div>
      );
    case "vts.tint":
      return (
        <div class="row">
          <Field label="Colour" narrow>
            <input type="color" value={t.color} onInput={(ev) => setTarget({ ...t, color: str(ev) })} data-input="target-color" />
          </Field>
          {seconds(t.durationMs, (durationMs) => setTarget({ ...t, durationMs }))}
        </div>
      );
    case "vts.postprocessing":
      return (
        <div class="row">
          <Field label="Preset, as saved in VTube Studio">
            <input value={t.preset} list={lid("p")} onInput={(ev) => setTarget({ ...t, preset: str(ev) })} data-input="target-preset" />
            <Options id={lid("p")} values={vts?.presets} />
          </Field>
          {seconds(t.durationMs, (durationMs) => setTarget({ ...t, durationMs }))}
        </div>
      );
    case "vts.parameter": {
      const first = t.moves[0] ?? { id: "", value: 0 };
      const setFirst = (m: Partial<typeof first>) => setTarget({ ...t, moves: [{ ...first, ...m }, ...t.moves.slice(1)] });
      return (
        <div class="stack">
          <div class="row">
            <Field label="Parameter" hint={vts?.parameters?.length ? undefined : "As VTube Studio lists it: FaceAngleX (turn), FaceAngleY (nod), FaceAngleZ (tilt), FacePositionY (up and down)."}>
              <input value={first.id} list={lid("m")} onInput={(ev) => setFirst({ id: str(ev) })} data-input="target-parameter" />
              <Options id={lid("m")} values={vts?.parameters} />
            </Field>
            <NumField label="How far" value={first.value} onChange={(value) => setFirst({ value })} hint={/^FaceAngle/.test(first.id) ? "degrees" : undefined} />
            <Field label="How" narrow>
              <select value={t.shape} onChange={(ev) => setTarget({ ...t, shape: (ev.target as HTMLSelectElement).value as typeof t.shape })} data-input="target-shape">
                <option value="wave">Back and forth</option>
                <option value="hold">Hold it there</option>
                <option value="fade">Jolt, then back</option>
              </select>
            </Field>
            {t.shape === "wave" && <NumField label="Swings a second" value={t.hz} onChange={(hz) => setTarget({ ...t, hz })} />}
            {seconds(t.durationMs, (durationMs) => setTarget({ ...t, durationMs }))}
          </div>
          <label class="toggle">
            <input type="checkbox" checked={t.mode === "set"} onChange={(ev) => setTarget({ ...t, mode: (ev.target as HTMLInputElement).checked ? "set" : "add" })} data-input="target-set" />
            Take the parameter over (off: the move is added to your face tracking)
          </label>
          {t.moves.length > 1 && (
            <p class="fine">
              And {t.moves.length - 1} more parameter{t.moves.length === 2 ? "" : "s"} at once.{" "}
              <button type="button" class="link" onClick={edit}>
                Edit as JSON
              </button>
            </p>
          )}
        </div>
      );
    }
    case "obs.filter":
      return (
        <div class="row">
          <Field label="OBS source or scene">
            <input value={t.sourceName} onInput={(ev) => setTarget({ ...t, sourceName: str(ev) })} data-input="target-source" />
          </Field>
          <Field label="Its filter">
            <input value={t.filterName} onInput={(ev) => setTarget({ ...t, filterName: str(ev) })} data-input="target-filter" />
          </Field>
          {seconds(t.durationMs, (durationMs) => setTarget({ ...t, durationMs }))}
        </div>
      );
    case "obs.source":
      return (
        <div class="row">
          <Field label="OBS source">
            <input value={t.sourceName} onInput={(ev) => setTarget({ ...t, sourceName: str(ev) })} data-input="target-source" />
          </Field>
          <Field label="In scene">
            <input value={t.sceneName ?? ""} placeholder="The live scene" onInput={(ev) => setTarget({ ...t, sceneName: str(ev) })} data-input="target-scene" />
          </Field>
          {seconds(t.durationMs, (durationMs) => setTarget({ ...t, durationMs }))}
        </div>
      );
    case "obs.scene":
      return (
        <div class="row">
          <Field label="OBS scene">
            <input value={t.sceneName} list={lid("s")} onInput={(ev) => setTarget({ ...t, sceneName: str(ev) })} data-input="target-scene" />
            <Options id={lid("s")} values={live.overlay.obs?.scene ? [live.overlay.obs.scene] : undefined} />
          </Field>
          {seconds(t.durationMs, (durationMs) => setTarget({ ...t, durationMs }))}
        </div>
      );
    case "obs.media":
      return (
        <Field label="OBS media source" hint="It plays from the start; it must be in the live scene.">
          <input value={t.inputName} onInput={(ev) => setTarget({ ...t, inputName: str(ev) })} data-input="target-media" />
        </Field>
      );
    case "game.action":
      return (
        <Field label="Game action" hint={live.overlay.game?.state === "ready" ? `${live.overlay.game.game ?? "The game"} offers ${live.overlay.game.actions?.length ?? 0}. Values passed with it are edited as JSON.` : "The game isn't connected, so its actions can't be listed. Values passed with it are edited as JSON."}>
          <input value={t.action} list={lid("g")} onInput={(ev) => setTarget({ ...t, action: str(ev) })} data-input="target-action" />
          <Options id={lid("g")} values={live.overlay.game?.actions?.map((a) => ({ value: a.id, label: a.name }))} />
        </Field>
      );
    case "streamerbot.action": {
      const sb = live.overlay.streamerbot;
      const off = sb?.state === "ready" && t.action && sb.actions?.some((a) => a.name === t.action && !a.enabled);
      return (
        <Field
          label="Streamer.bot action"
          hint={sb?.state === "ready" ? `Streamer.bot has ${sb.actions?.length ?? 0} actions.${off ? " This one is turned off: turn it on in Streamer.bot." : ""} It gets %crowdcueEffect% and %crowdcueViewer%; more arguments are edited as JSON. Charged once Streamer.bot takes the request.` : "Streamer.bot isn't connected to the overlay, so its actions can't be listed. Add &sb=ws://127.0.0.1:8080/ to the overlay's URL if it isn't on the default address."}
        >
          <input value={t.action} list={lid("b")} onInput={(ev) => setTarget({ ...t, action: str(ev) })} data-input="target-sb-action" />
          <Options id={lid("b")} values={sb?.actions?.filter((a) => a.enabled).map((a) => ({ value: a.name, label: "" }))} />
        </Field>
      );
    }
    case "overlay.tts": {
      const m = card.effect.message ?? { maxChars: 150, review: true, reviewMs: 120_000, turnMs: 600_000 };
      return (
        <div class="stack">
          <div class="row">
            <Field label="Voice">
              <input value={t.voice ?? ""} list={lid("v")} placeholder="The default voice" onInput={(ev) => setTarget({ ...t, voice: str(ev) })} data-input="target-voice" />
              <Options id={lid("v")} values={live.overlay.speech?.voices?.map((v) => ({ value: v.name, label: v.lang }))} />
            </Field>
            <NumField label="Longest message" value={m.maxChars} onChange={(maxChars) => setEffect({ message: { ...m, maxChars } })} hint="characters" />
          </div>
          <label class="toggle">
            <input type="checkbox" checked={m.review} onChange={(ev) => setEffect({ message: { ...m, review: (ev.target as HTMLInputElement).checked } })} data-input="message-review" />
            Approve each message before it's read (the viewer is charged only once it's read)
          </label>
        </div>
      );
    }
    case "overlay.alert":
      return <p class="fine">Shows the alert below on the overlay, and nothing else.</p>;
    case "combo":
    case "overlay.track":
      return (
        <p class="fine">
          {t.kind === "combo" ? `${t.steps.length} step${t.steps.length === 1 ? "" : "s"} at once.` : `${card.effect.request?.tracks.length ?? 0} song${card.effect.request?.tracks.length === 1 ? "" : "s"} to pick from.`} This kind is edited as JSON.{" "}
          <button type="button" class="link" onClick={edit}>
            Edit as JSON
          </button>
        </p>
      );
  }
}
