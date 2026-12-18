import { boardName, boardIcon } from "./branding";
import { SettingsPage } from "./Settings";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  pointerWithin,
  rectIntersection,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CrewView } from "./Agents";
import { MemoryView, useMemoryPending } from "./Memory";
import { StatsView } from "./Stats";
import { WatchView } from "./Watch";
import { PairRequired, api, type Session } from "./api";
import { BackupBanner, CardView, BuildkiteBanner, ClickHouseBanner, CloudflareBanner, ExecutorPicker, GleanBanner, GoogleBanner, GrafanaBanner, Hideable, JiraBanner, PhoneIcon, bannerSince, PlusIcon, SortableCard, TelegramBanner, googleBannerKey, memberIssue } from "./components";
import { CrewPicker, Drawer } from "./Drawer";
import { Markdown, setSlackTeams } from "./markdown";
import { PairScreen, PhonePanel } from "./Pairing";
import { CliApprovePanel } from "./Cli";
import { BUCKETS, BUCKET_NAMES, type Board, type Bucket, type Card, type Executor } from "./types";
import { matches } from "./util";

type Items = Record<Bucket, Card[]>;
type Route = { kind: "board" } | { kind: "task"; ref: string; focus?: string } | { kind: "brief" } | { kind: "help" } | { kind: "settings" } | { kind: "phone" } | { kind: "pair"; code: string } | { kind: "cli"; code: string };

const HINTS: Record<Bucket, string> = {
  triage: "New tasks land here",
  active: "What you're on",
  later: "Will do, not now",
  backlog: "Maybe, someday",
};

/** On a phone, a tab per column, and Snoozed when anything is (D-98). */
type Tab = Bucket | "snoozed";

const isBucket = (id: unknown) => (BUCKETS as string[]).includes(String(id));

/**
 * What a dragged card is over: a card under the pointer (closest one), else the column under the
 * pointer. closestCorners alone prefers a small card in the old column over a tall empty one.
 * Inside a column, the gaps between cards count as the nearest card, and anywhere below the last
 * card counts as the column itself, which means "the bottom".
 */
const collision: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  if (!hits.length) return rectIntersection(args);
  const cards = hits.filter((h) => !isBucket(h.id));
  if (cards.length) return closestCenter({ ...args, droppableContainers: args.droppableContainers.filter((d) => cards.some((c) => c.id === d.id)) });
  const column = hits.find((h) => isBucket(h.id));
  const pointer = args.pointerCoordinates;
  if (!column || !pointer) return hits;
  const inColumn = args.droppableContainers.filter((d) => d.data.current?.sortable?.containerId === column.id);
  const bottom = Math.max(...inColumn.map((d) => args.droppableRects.get(d.id)?.bottom ?? -Infinity));
  if (!inColumn.length || pointer.y > bottom) return [column];
  return closestCenter({ ...args, droppableContainers: inColumn });
};

/**
 * Mouse and pen only. Pointer events fire for touches too, and this sensor would claim them before
 * the TouchSensor saw them, turning every swipe that moved 6px into a drag instead of a scroll.
 */
class MouseOrPenSensor extends PointerSensor {
  static activators = PointerSensor.activators.map((a) => ({
    ...a,
    handler: (e: Parameters<typeof a.handler>[0], opts: Parameters<typeof a.handler>[1]) => e.nativeEvent.pointerType !== "touch" && a.handler(e, opts),
  }));
}

/** Cards read just now lose their dot. */
function readNow(read: { ref: string; until: number }[]) {
  const now = Date.now();
  const refs = new Set(read.filter((r) => r.until > now).map((r) => r.ref));
  return (c: Card): Card => (c.unread && (refs.has(c.identifier) || refs.has(c.id)) ? { ...c, unread: false } : c);
}

const mapItems = (items: Items, f: (c: Card) => Card) => Object.fromEntries(BUCKETS.map((b) => [b, items[b].map(f)])) as Items;

function parseRoute(): Route {
  const h = decodeURIComponent(location.hash.replace(/^#\/?/, ""));
  // #/t/PEN-12 opens a task; #/t/PEN-12/PEN-15 opens it on the agent working in PEN-15 (D-45).
  if (h.startsWith("t/")) {
    const [ref = "", focus] = h.slice(2).split("/");
    return { kind: "task", ref, ...(focus ? { focus } : {}) };
  }
  if (h === "brief") return { kind: "brief" };
  if (h === "help") return { kind: "help" };
  if (h === "settings") return { kind: "settings" };
  if (h === "phone") return { kind: "phone" };
  if (h.startsWith("pair/")) return { kind: "pair", code: h.slice(5) };
  if (h.startsWith("cli/")) return { kind: "cli", code: h.slice(4) };
  return { kind: "board" };
}
const go = (hash: string) => {
  if (location.hash !== hash) location.hash = hash;
};

function useMedia(query: string) {
  const [on, setOn] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const f = () => setOn(m.matches);
    m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, [query]);
  return on;
}

type View = "board" | "agents" | "memory" | "stats" | "watch";
const VIEW_KEY = "pennyworth.view";
const savedView = (): View => {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === "agents" || v === "memory" || v === "stats" || v === "watch" ? v : "board";
  } catch {
    return "board";
  }
};

interface Toast {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
}

export function App() {
  const [board, setBoard] = useState<Board | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [needsPairing, setNeedsPairing] = useState(false);
  const [items, setItems] = useState<Items | null>(null);
  const [error, setError] = useState("");
  const [route, setRoute] = useState<Route>(parseRoute);
  const [query, setQuery] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [showRecurring, setShowRecurring] = useState(false);
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("active");
  // #/watch opens the attack monitor's view (a link from Settings or a bookmark); otherwise the last one used.
  const [view, setViewState] = useState<View>(() => (location.hash === "#/watch" ? "watch" : savedView()));
  const setView = useCallback((v: View) => {
    setViewState(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {}
  }, []);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [creating, setCreating] = useState(false);
  // Memory proposals waiting for review (D-61), for the nav badge.
  const [memoryChanged, setMemoryChanged] = useState(0);
  const memoryPending = useMemoryPending(memoryChanged);
  const mobile = useMedia("(max-width: 860px)");
  const holdUntil = useRef(0); // ignore polls briefly after a local change, so cards don't jump back
  const itemsRef = useRef<Items | null>(null);
  itemsRef.current = items;
  const dragFrom = useRef<Bucket | null>(null);
  // The task open now, and the one just closed for a few seconds: read here, whatever a poll already under way says.
  const read = useRef<{ ref: string; until: number }[]>([]);
  const searchRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLInputElement>(null);

  const toast = useCallback((text: string, action?: Toast["action"]) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, action }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), action ? 7000 : 3500);
  }, []);

  const seq = useRef(0); // only the latest board request counts (an old 401 must not undo pairing)
  const refresh = useCallback(async (force = false) => {
    const n = ++seq.current;
    try {
      const b = await api.board();
      if (n !== seq.current) return;
      setSlackTeams(b.slackTeams ?? {});
      const seen = readNow(read.current);
      const buckets = mapItems(b.buckets, seen);
      setBoard({ ...b, buckets, done: b.done.map(seen), recurring: b.recurring.map(seen), snoozed: b.snoozed.map(seen) });
      setError("");
      setNeedsPairing(false);
      if (force || Date.now() > holdUntil.current) setItems(buckets);
    } catch (e) {
      if (n !== seq.current) return;
      if (e instanceof PairRequired) setNeedsPairing(true);
      else setError((e as Error).message);
    }
  }, []);

  // Hide a connection banner while its state lasts (D-67); Settings brings it back.
  const hideBanner = useCallback((id: string, since: string) => {
    setBoard((b) => (b ? { ...b, hiddenBanners: { ...(b.hiddenBanners ?? {}), [id]: since } } : b));
    api.hideBanner(id, since).then(
      () => toast("Hidden until it changes. Settings still shows it."),
      (e) => (toast(`Couldn't hide it: ${(e as Error).message}`), void refresh()),
    );
  }, [toast, refresh]);

  useEffect(() => {
    api.session().then(setSession, () => {});
    void refresh(true);
    const t = setInterval(() => document.visibilityState === "visible" && !dragFrom.current && void refresh(), 10_000);
    const vis = () => document.visibilityState === "visible" && void refresh();
    document.addEventListener("visibilitychange", vis);
    const hash = () => setRoute(parseRoute());
    window.addEventListener("hashchange", hash);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", vis);
      window.removeEventListener("hashchange", hash);
    };
  }, [refresh]);

  // Opening a task reads it: its dot goes at once, not on the next poll.
  const openRef = route.kind === "task" ? route.ref : null;
  useEffect(() => {
    if (!openRef) return;
    read.current = [...read.current.filter((r) => r.ref !== openRef && r.until > Date.now()), { ref: openRef, until: Infinity }];
    const seen = readNow(read.current);
    setItems((cur) => (cur ? mapItems(cur, seen) : cur));
    setBoard((b) => (b ? { ...b, buckets: mapItems(b.buckets, seen), done: b.done.map(seen), recurring: b.recurring.map(seen), snoozed: b.snoozed.map(seen) } : b));
    return () => void (read.current = read.current.map((r) => (r.ref === openRef ? { ...r, until: Date.now() + 15_000 } : r)));
  }, [openRef]);

  // Mobile starts on Triage when there's something to sort, else In Progress.
  const startedTab = useRef(false);
  useEffect(() => {
    if (items && !startedTab.current) {
      startedTab.current = true;
      setTab(items.triage.length ? "triage" : "active");
    }
  }, [items]);

  const hold = () => (holdUntil.current = Date.now() + 4000);
  const bucketOf = (id: string, src = itemsRef.current): Bucket | undefined => (src ? BUCKETS.find((b) => src[b].some((c) => c.id === id)) : undefined);

  // ---------------------------------------------------------------- actions

  async function moveCard(id: string, to: Bucket, position: "top" | "bottom" = "top") {
    const cur = itemsRef.current;
    const from = bucketOf(id);
    // A snoozed task isn't in a column: moving it wakes it.
    const snoozed = !from ? board?.snoozed.find((c) => c.id === id) : undefined;
    if (snoozed) return wakeCard(snoozed, to);
    if (!cur || !from) return;
    const card = cur[from].find((c) => c.id === id)!;
    if (from !== to) {
      hold();
      setItems({ ...cur, [from]: cur[from].filter((c) => c.id !== id), [to]: position === "top" ? [card, ...cur[to]] : [...cur[to], card] });
    }
    try {
      await api.move(id, to, position);
      if (from !== to) toast(`Moved to ${BUCKET_NAMES[to]}`);
    } catch (e) {
      toast(`Couldn't move: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  /**
   * Snooze (D-98): out of its column until `date`, then back on top of In Progress. Snoozing again
   * changes the date. Undo cancels it, and the task is back where it was.
   */
  async function snoozeCard(id: string, date: string) {
    const cur = itemsRef.current;
    const from = bucketOf(id);
    if (cur && from) {
      const card = { ...cur[from].find((c) => c.id === id)!, scheduled: { date, bucket: "active" as Bucket }, back: undefined };
      hold();
      setItems({ ...cur, [from]: cur[from].filter((c) => c.id !== id) });
      setBoard((b) => (b ? { ...b, snoozed: [...b.snoozed.filter((c) => c.id !== id), card].sort((x, y) => x.scheduled!.date.localeCompare(y.scheduled!.date)) } : b));
    }
    try {
      await api.schedule(id, { date, bucket: "active" });
      const day = new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
      toast(`Snoozed until ${day}`, from ? { label: "Undo", run: () => void api.schedule(id, { clear: true }).then(() => refresh(true)) } : undefined);
      void refresh(true);
    } catch (e) {
      toast(`Couldn't snooze: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  /** Wake a snoozed task now, to the top of a column (a move by hand ends the snooze). */
  async function wakeCard(card: Card, to: Bucket) {
    hold();
    setBoard((b) => (b ? { ...b, snoozed: b.snoozed.filter((c) => c.id !== card.id) } : b));
    setItems((cur) => (cur ? { ...cur, [to]: [{ ...card, scheduled: undefined }, ...cur[to]] } : cur));
    try {
      await api.move(card.id, to, "top");
      toast(`Moved to ${BUCKET_NAMES[to]}`);
      void refresh(true);
    } catch (e) {
      toast(`Couldn't move: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  async function reorder(id: string, delta: number) {
    const cur = itemsRef.current;
    const b = bucketOf(id);
    if (!cur || !b) return;
    const list = cur[b];
    const i = list.findIndex((c) => c.id === id);
    const j = Math.max(0, Math.min(list.length - 1, i + delta));
    if (i === j) return;
    const next = arrayMove(list, i, j);
    hold();
    setItems({ ...cur, [b]: next });
    await api.order(b, next.map((c) => c.id)).catch(() => refresh(true));
  }

  async function markDone(card: Card) {
    // Open subtasks (D-68): the task asks whether they close too.
    if (card.subtasks?.open) {
      go(`#/t/${card.identifier}`);
      toast(`${card.identifier} has ${card.subtasks.open} open subtask${card.subtasks.open === 1 ? "" : "s"}: close it here`);
      return;
    }
    const cur = itemsRef.current;
    const b = bucketOf(card.id);
    if (cur && b) hold(), setItems({ ...cur, [b]: cur[b].filter((c) => c.id !== card.id) });
    try {
      await api.update(card.id, { status: "done" });
      toast(`${card.identifier} done`, {
        label: "Undo",
        run: () => void api.update(card.id, { status: card.status === "in_progress" ? "in_progress" : "todo" }).then(() => refresh(true)),
      });
      void refresh();
    } catch (e) {
      toast(`Couldn't update: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  /** Merge a task into another of yours from the board (D-56): it's cancelled, so it leaves its column. */
  async function mergeCard(card: Card, into: Card) {
    const cur = itemsRef.current;
    const b = bucketOf(card.id);
    if (cur && b) hold(), setItems({ ...cur, [b]: cur[b].filter((c) => c.id !== card.id) });
    try {
      const r = await api.merge(card.id, into.identifier);
      toast(`${r.merged} merged into ${r.into}`, { label: "Open", run: () => go(`#/t/${r.into}`) });
      void refresh(true);
    } catch (e) {
      toast(`Couldn't merge: ${(e as Error).message}`);
      void refresh(true);
    }
  }

  async function addTask(title: string, bucket: Bucket) {
    try {
      const t = await api.create(title, bucket);
      toast(`Added ${t.identifier} to ${BUCKET_NAMES[bucket]}`);
      await refresh(true);
    } catch (e) {
      toast(`Couldn't add: ${(e as Error).message}`);
    }
  }

  // ---------------------------------------------------------------- drag and drop

  const sensors = useSensors(
    useSensor(MouseOrPenSensor, { activationConstraint: { distance: 6 } }),
    // touch: a deliberate long press drags, anything that moves first scrolls
    useSensor(TouchSensor, { activationConstraint: { delay: 350, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function onDragStart(e: DragStartEvent) {
    setActiveId(String(e.active.id));
    dragFrom.current = bucketOf(String(e.active.id)) ?? null;
    if (e.activatorEvent.type === "touchstart") navigator.vibrate?.(10);
  }

  function containerOf(id: string): Bucket | undefined {
    return (BUCKETS as string[]).includes(id) ? (id as Bucket) : bucketOf(id);
  }

  function onDragOver(e: DragOverEvent) {
    const over = e.over && String(e.over.id);
    const id = String(e.active.id);
    const cur = itemsRef.current;
    if (!over || !cur) return;
    const from = bucketOf(id);
    const to = containerOf(over);
    if (!from || !to) return;
    if (from === to) {
      // below the last card of its own column: show it at the bottom
      const list = cur[from];
      if (over === to && list[list.length - 1]?.id !== id) setItems({ ...cur, [from]: [...list.filter((c) => c.id !== id), list.find((c) => c.id === id)!] });
      return;
    }
    const card = cur[from].find((c) => c.id === id)!;
    const idx = cur[to].findIndex((c) => c.id === over);
    const target = [...cur[to]];
    target.splice(idx < 0 ? target.length : idx, 0, card);
    setItems({ ...cur, [from]: cur[from].filter((c) => c.id !== id), [to]: target });
  }

  function onDragEnd(e: DragEndEvent) {
    const id = String(e.active.id);
    const over = e.over && String(e.over.id);
    const from = dragFrom.current;
    setActiveId(null);
    dragFrom.current = null;
    let cur = itemsRef.current;
    if (!cur || !over) return void refresh(true);
    const b = bucketOf(id);
    if (!b) return;
    const list = cur[b];
    const oldIndex = list.findIndex((c) => c.id === id);
    const newIndex = over === b ? list.length - 1 : list.findIndex((c) => c.id === over);
    if (newIndex >= 0 && oldIndex !== newIndex) {
      cur = { ...cur, [b]: arrayMove(list, oldIndex, newIndex) };
      setItems(cur);
    }
    hold();
    void api.order(b, cur[b].map((c) => c.id)).catch(() => refresh(true));
    if (from && from !== b) toast(`Moved to ${BUCKET_NAMES[b]}`);
  }

  // ---------------------------------------------------------------- keyboard

  const visibleBuckets: Bucket[] = mobile ? (tab === "snoozed" ? [] : [tab]) : BUCKETS;
  const filtered = useMemo(() => {
    if (!items) return null;
    return Object.fromEntries(BUCKETS.map((b) => [b, items[b].filter((c) => matches(c, query))])) as Items;
  }, [items, query]);

  // Search reaches every task, closed ones too (the board only holds 48 hours of those): asked of the
  // server once typing pauses, and shown in its own column, without the cards already on the board.
  const [found, setFound] = useState<{ q: string; tasks: Card[] } | null>(null);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 3) return setFound(null);
    let live = true;
    const t = setTimeout(() => {
      api.search(q).then((r) => live && setFound({ q, tasks: r.tasks }), () => live && setFound({ q, tasks: [] }));
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const el = e.target as HTMLElement;
      const typing = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
      if (e.key === "Escape") {
        if (creating) return setCreating(false);
        if (typing) return el.blur();
        if (route.kind !== "board") return go("#/");
        if (query) return setQuery("");
        return setSelected(null);
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (route.kind === "task" || route.kind === "brief" || route.kind === "settings") return;
      const lists = filtered;
      if (!lists) return;
      const cols = visibleBuckets;
      const pos = () => {
        for (const b of cols) {
          const i = lists[b].findIndex((c) => c.id === selected);
          if (i >= 0) return { b, i };
        }
        return undefined;
      };
      const select = (card: Card | undefined) => {
        if (!card) return;
        setSelected(card.id);
        requestAnimationFrame(() => document.querySelector(`[data-card="${card.id}"]`)?.scrollIntoView({ block: "nearest" }));
      };
      const p = pos();
      const k = e.key;
      if (k === "/") return e.preventDefault(), searchRef.current?.focus();
      if (k === "c" || k === "n") return e.preventDefault(), setCreating(true);
      if (k === "b") return go("#/brief");
      if (k === "?") return go("#/help");
      if (k === "a") return setView(view === "agents" ? "board" : "agents");
      if (view !== "board") return;
      if (k === "d") return setShowDone((s) => !s);
      if (k === "r") return setShowRecurring((s) => !s);
      if (k === "s") return setShowSnoozed((s) => !s);
      if (k === "j" || k === "ArrowDown") {
        e.preventDefault();
        if (e.shiftKey && p) return void reorder(lists[p.b][p.i]!.id, 1);
        if (!p) return select(cols.map((b) => lists[b][0]).find(Boolean));
        return select(lists[p.b][p.i + 1]);
      }
      if (k === "k" || k === "ArrowUp") {
        e.preventDefault();
        if (e.shiftKey && p) return void reorder(lists[p.b][p.i]!.id, -1);
        if (p) return select(lists[p.b][p.i - 1]);
        return;
      }
      if (k === "J" && p) return e.preventDefault(), void reorder(lists[p.b][p.i]!.id, 1);
      if (k === "K" && p) return e.preventDefault(), void reorder(lists[p.b][p.i]!.id, -1);
      if ((k === "h" || k === "ArrowLeft" || k === "l" || k === "ArrowRight") && !mobile) {
        e.preventDefault();
        const dir = k === "h" || k === "ArrowLeft" ? -1 : 1;
        let ci = p ? cols.indexOf(p.b) : 0;
        for (let n = 0; n < cols.length; n++) {
          ci += dir;
          if (ci < 0 || ci >= cols.length) return;
          const list = lists[cols[ci]!];
          if (list.length) return select(list[Math.min(p?.i ?? 0, list.length - 1)]);
        }
        return;
      }
      if (!p) return;
      const card = lists[p.b][p.i]!;
      if (k === "Enter" || k === "o") return go(`#/t/${card.identifier}`);
      if (k === "m") return e.preventDefault(), document.querySelector<HTMLButtonElement>(`[data-card="${card.id}"] [aria-label="Merge into"]`)?.click();
      if (k === "e" || k === "x") {
        const next = lists[p.b][p.i + 1] ?? lists[p.b][p.i - 1];
        setSelected(next?.id ?? null);
        return void markDone(card);
      }
      const n = Number(k);
      if (n >= 1 && n <= BUCKETS.length) {
        const next = lists[p.b][p.i + 1] ?? lists[p.b][p.i - 1];
        if (BUCKETS[n - 1] !== p.b && mobile) setSelected(next?.id ?? null);
        return void moveCard(card.id, BUCKETS[n - 1]!);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ---------------------------------------------------------------- render

  const paired = useCallback(() => {
    setRoute({ kind: "board" }); // the pairing link was replaced in history without a hashchange
    setNeedsPairing(false);
    void api.session().then(setSession);
    void refresh(true);
  }, [refresh]);
  if (route.kind === "pair" && session?.mode !== "local") return <PairScreen code={route.code} onPaired={paired} />;
  if (needsPairing) return <PairScreen onPaired={paired} />;

  if (!board || !items || !filtered)
    return <div className="splash">{error ? <>Can't reach the board: {error}</> : <span className="spinner" />}</div>;

  const active = activeId ? BUCKETS.flatMap((b) => items[b]).find((c) => c.id === activeId) : undefined;
  // Agents waiting on you (D-45): a question or result to read, a stuck run, or a proposal to approve.
  const waiting = [...BUCKETS.flatMap((b) => items[b]), ...board.recurring, ...board.snoozed].flatMap((c) => (c.crew ?? []).filter((m) => m.state === "needs" || m.state === "failed" || m.state === "proposed").map((m) => `${c.identifier}/${memberIssue(m)}`));
  const counts = Object.fromEntries(BUCKETS.map((b) => [b, items[b].length])) as Record<Bucket, number>;
  const mergeTargets = BUCKETS.flatMap((b) => items[b]).filter((c) => c.assignee === "me" && !c.recurring);
  const openCard = (c: Card) => {
    setSelected(c.id);
    go(`#/t/${c.identifier}`);
  };

  // Sections replace the whole page; the Show toggles next to search only add columns to the board.
  const sections = (
    <nav className="sections" aria-label="Sections">
      <button className={view === "board" ? "on" : ""} aria-current={view === "board" ? "page" : undefined} onClick={() => setView("board")}>
        Board
      </button>
      <button className={view === "agents" ? "on" : ""} aria-current={view === "agents" ? "page" : undefined} onClick={() => setView("agents")} title="The crew and what they're on (a)">
        {board.agentsActive > 0 && <span className="live-dot" />}
        Crew
        {board.agentsActive > 0 && <span className="btn-count">{board.agentsActive}</span>}
      </button>
      <button className={view === "memory" ? "on" : ""} aria-current={view === "memory" ? "page" : undefined} onClick={() => setView("memory")} title="What the agents remember, and their proposals to review">
        Memory
        {memoryPending > 0 && <span className="btn-count needs">{memoryPending}</span>}
      </button>
      <button className={view === "stats" ? "on" : ""} aria-current={view === "stats" ? "page" : undefined} onClick={() => setView("stats")} title="What the agents cost and do, over time">
        Stats
      </button>
      <button className={view === "watch" ? "on" : ""} aria-current={view === "watch" ? "page" : undefined} onClick={() => setView("watch")} title="The attack monitor: every check, open incidents and what Cliff has learned">
        Watch
      </button>
    </nav>
  );

  return (
    <div className={`app${mobile ? " mobile" : ""}`}>
      <header className="topbar">
        <a className="brand" href="#/" onClick={() => (setQuery(""), setView("board"))}>
          <img src={boardIcon} alt="" />
          <span>{boardName}</span>
        </a>
        {route.kind !== "settings" && <>
        {!mobile && sections}
        <span className="spacer topbar-spacer" />
        <div className="search">
          <input ref={searchRef} type="search" placeholder="Search  /" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        {view === "board" && !mobile && (
          <div className="show-group" role="group" aria-label="Show columns">
            <span className="show-label">Show</span>
            {board.snoozed.length > 0 && (
              <button className={showSnoozed ? "on" : ""} aria-pressed={showSnoozed} onClick={() => setShowSnoozed(!showSnoozed)} title="Snoozed tasks (s)">
                Snoozed <span className="btn-count">{board.snoozed.length}</span>
              </button>
            )}
            {board.recurring.length > 0 && (
              <button className={showRecurring ? "on" : ""} aria-pressed={showRecurring} onClick={() => setShowRecurring(!showRecurring)} title="Recurring tasks (r)">
                Recurring
              </button>
            )}
            <button className={showDone ? "on" : ""} aria-pressed={showDone} onClick={() => setShowDone(!showDone)} title="Recently done (d)">
              Done
            </button>
          </div>
        )}
        {waiting.length > 0 && (
          <a className="btn" href={`#/t/${waiting[0]}`} title="Open the next agent waiting on you">
            Needs you <span className="btn-count needs">{waiting.length}</span>
          </a>
        )}
        {board.brief && (
          <a className="btn" href="#/brief" title="Today's brief (b)">
            Brief
          </a>
        )}
        <button className="btn primary" onClick={() => setCreating(true)} title="New task (c)">
          {mobile ? <PlusIcon /> : <><span className="new-icon"><PlusIcon /></span><span className="new-label">New task</span></>}
        </button>
        {session?.mode === "local" && session.lan && !mobile && (
          <a className="icon-btn narrow-hide" href="#/phone" title="Open the board on your phone">
            <PhoneIcon />
          </a>
        )}
        {!mobile && (
          <a className="icon-btn narrow-hide" href="#/help" title="Keyboard shortcuts (?)">
            ?
          </a>
        )}
        </>}
        {route.kind === "settings" && <span className="spacer" />}
        <a className="icon-btn" href="#/settings" title="Settings" aria-label="Settings" aria-current={route.kind === "settings" ? "page" : undefined}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <path d="m9 3-.6 2.5-2 .9L4 5.7 2 9l1.8 1.8v2.4L2 15l2 3.3 2.4-.7 2 .9L9 21h6l.6-2.5 2-.9 2.4.7 2-3.3-1.8-1.8v-2.4L22 9l-2-3.3-2.4.7-2-.9L15 3Z" />
            <circle cx="12" cy="12" r="3.2" />
          </svg>
        </a>
      </header>

      {route.kind === "settings" && <SettingsPage canConnect={session?.mode === "local" && ["localhost", "127.0.0.1"].includes(location.hostname)} />}
      {error && <div className="offline">Offline: {error}. Retrying…</div>}
      {route.kind !== "settings" && <>
      <Hideable id="google" since={googleBannerKey(board.google)} hidden={board.hiddenBanners} onHide={hideBanner}>
        <GoogleBanner google={board.google} canReconnect={session?.mode === "local" && ["localhost", "127.0.0.1"].includes(location.hostname)} />
      </Hideable>
      <Hideable id="telegram" since={bannerSince(board.telegram, ["missing", "ended"])} hidden={board.hiddenBanners} onHide={hideBanner}>
        <TelegramBanner telegram={board.telegram} canSignIn={session?.mode === "local" && ["localhost", "127.0.0.1"].includes(location.hostname)} />
      </Hideable>
      <Hideable id="glean" since={bannerSince(board.glean, ["missing", "expired"])} hidden={board.hiddenBanners} onHide={hideBanner}>
        <GleanBanner glean={board.glean} canConnect={session?.mode === "local" && ["localhost", "127.0.0.1"].includes(location.hostname)} />
      </Hideable>
      <Hideable id="grafana" since={bannerSince(board.grafana, ["missing", "expired"])} hidden={board.hiddenBanners} onHide={hideBanner}>
        <GrafanaBanner grafana={board.grafana} canConnect={session?.mode === "local" && ["localhost", "127.0.0.1"].includes(location.hostname)} />
      </Hideable>
      <Hideable id="clickhouse" since={bannerSince(board.clickhouse, ["missing", "expired"])} hidden={board.hiddenBanners} onHide={hideBanner}>
        <ClickHouseBanner clickhouse={board.clickhouse} canConnect={session?.mode === "local" && ["localhost", "127.0.0.1"].includes(location.hostname)} />
      </Hideable>
      <Hideable id="cloudflare" since={bannerSince(board.cloudflare, ["missing", "expired"])} hidden={board.hiddenBanners} onHide={hideBanner}>
        <CloudflareBanner cloudflare={board.cloudflare} canConnect={session?.mode === "local" && ["localhost", "127.0.0.1"].includes(location.hostname)} />
      </Hideable>
      <Hideable id="buildkite" since={bannerSince(board.buildkite, ["missing", "expired"])} hidden={board.hiddenBanners} onHide={hideBanner}>
        <BuildkiteBanner buildkite={board.buildkite} canConnect={session?.mode === "local" && ["localhost", "127.0.0.1"].includes(location.hostname)} />
      </Hideable>
      <Hideable id="jira" since={bannerSince(board.jira, ["missing", "expired"])} hidden={board.hiddenBanners} onHide={hideBanner}>
        <JiraBanner jira={board.jira} canConnect={session?.mode === "local" && ["localhost", "127.0.0.1"].includes(location.hostname)} />
      </Hideable>
      <BackupBanner backup={board.backup} />

      {mobile && <div className="sections-row">{sections}</div>}
      {mobile && view === "board" && (
        <nav className="tabs">
          {BUCKETS.map((b) => (
            <button key={b} className={b === tab ? "on" : ""} onClick={() => setTab(b)}>
              {BUCKET_NAMES[b]}
              {counts[b] > 0 && <span className="count">{counts[b]}</span>}
            </button>
          ))}
          {(board.snoozed.length > 0 || tab === "snoozed") && (
            <button className={tab === "snoozed" ? "on" : ""} onClick={() => setTab("snoozed")}>
              Snoozed
              {board.snoozed.length > 0 && <span className="count">{board.snoozed.length}</span>}
            </button>
          )}
        </nav>
      )}

      {view === "agents" && <CrewView query={query} crew={board.assignees} onPairing={() => setNeedsPairing(true)} />}
      {view === "memory" && <MemoryView query={query} onPairing={() => setNeedsPairing(true)} onChanged={() => setMemoryChanged((n) => n + 1)} />}
      {view === "stats" && <StatsView onPairing={() => setNeedsPairing(true)} />}
      {view === "watch" && <WatchView onPairing={() => setNeedsPairing(true)} />}
      <main className="columns" hidden={view !== "board"}>
        <DndContext sensors={sensors} collisionDetection={collision} onDragStart={onDragStart} onDragOver={onDragOver} onDragEnd={onDragEnd} onDragCancel={() => (setActiveId(null), (dragFrom.current = null), void refresh(true))}>
          {visibleBuckets.map((b) => (
            <Column
              key={b}
              bucket={b}
              cards={filtered[b]}
              total={counts[b]}
              board={board}
              selected={selected}
              dragDisabled={!!query}
              onOpen={openCard}
              onDone={markDone}
              onMove={(c, to) => void moveCard(c.id, to)}
              onSnooze={(c, date) => void snoozeCard(c.id, date)}
              onMerge={(c, into) => void mergeCard(c, into)}
              mergeTargets={mergeTargets}
              onAdd={(title) => addTask(title, b)}
              addRef={b === "triage" ? addRef : undefined}
              timezone={board.timezone}
            />
          ))}
          <DragOverlay dropAnimation={null}>{active && <CardView card={active} assignees={board.assignees} overlay onOpen={() => {}} />}</DragOverlay>
        </DndContext>
        {(mobile ? tab === "snoozed" : showSnoozed) && (
          <section className="column column-snoozed">
            <header className="col-head">
              <h2>Snoozed</h2>
              <span className="count">{board.snoozed.length}</span>
              <span className="hint">Back on the day</span>
            </header>
            <div className="col-body">
              {board.snoozed.filter((c) => matches(c, query)).map((c) => (
                <CardView
                  key={c.id}
                  card={c}
                  assignees={board.assignees}
                  selected={c.id === selected}
                  onOpen={openCard}
                  onDone={markDone}
                  onMove={(card, to) => void wakeCard(card, to)}
                  onSnooze={(card, date) => void snoozeCard(card.id, date)}
                  timezone={board.timezone}
                />
              ))}
              {!board.snoozed.length && <p className="empty">Nothing snoozed.</p>}
            </div>
          </section>
        )}
        {showRecurring && (
          <section className="column column-done">
            <header className="col-head">
              <h2>Recurring</h2>
              <span className="count">{board.recurring.length}</span>
              <span className="hint">Runs land on top of In Progress</span>
            </header>
            <div className="col-body">
              {board.recurring.filter((c) => matches(c, query)).map((c) => (
                <CardView key={c.id} card={c} assignees={board.assignees} onOpen={openCard} />
              ))}
              {!board.recurring.length && <p className="empty">Nothing repeats yet. Open a task and use Repeats.</p>}
            </div>
          </section>
        )}
        {showDone && (
          <section className="column column-done">
            <header className="col-head">
              <h2>Done</h2>
              <span className="count">{board.done.length}</span>
              <span className="hint">Last 48 hours</span>
            </header>
            <div className="col-body">
              {board.done.filter((c) => matches(c, query)).map((c) => (
                <CardView key={c.id} card={c} assignees={board.assignees} closed onOpen={openCard} />
              ))}
              {!board.done.length && <p className="empty">Nothing closed recently.</p>}
            </div>
          </section>
        )}
        {query.trim().length >= 3 && (() => {
          const onBoard = new Set([...BUCKETS.flatMap((b) => items[b]), ...board.snoozed, ...board.recurring, ...(showDone ? board.done : [])].map((c) => c.id));
          const rest = (found?.tasks ?? []).filter((c) => !onBoard.has(c.id));
          const searching = found?.q !== query.trim();
          return (
            <section className="column column-done">
              <header className="col-head">
                <h2>Everywhere</h2>
                {!searching && <span className="count">{rest.length}</span>}
                <span className="hint">All tasks, closed too</span>
              </header>
              <div className="col-body">
                {rest.map((c) => (
                  <CardView key={c.id} card={c} assignees={board.assignees} closed={c.status === "done" || c.status === "cancelled"} onOpen={openCard} />
                ))}
                {!rest.length && <p className="empty">{searching ? "Searching…" : "Nothing else matches."}</p>}
              </div>
            </section>
          );
        })()}
      </main>
      </>}

      {route.kind === "task" && (
        <Drawer
          key={route.ref}
          refId={route.ref}
          focus={route.focus}
          board={board}
          onClose={() => go("#/")}
          onChanged={() => void refresh(true)}
          onMove={(id, b) => moveCard(id, b)}
          onSnooze={(id, date) => snoozeCard(id, date)}
          toast={toast}
        />
      )}
      {route.kind === "brief" && board.brief && (
        <div className="drawer-backdrop" onPointerDown={(e) => e.target === e.currentTarget && go("#/")}>
          <aside className="drawer brief" role="dialog" aria-label="Brief">
            <header className="drawer-head">
              <span className="ident">{board.brief.identifier}</span>
              <span className="spacer" />
              <button className="btn" onClick={() => void api.update(board.brief!.id, { status: "done" }).then(() => (go("#/"), refresh(true)))}>
                Mark read
              </button>
              <a className="icon-btn" href="#/" aria-label="Close">
                ✕
              </a>
            </header>
            <div className="drawer-scroll">
              <Markdown text={board.brief.description} prefix={board.prefix} className="brief-md" />
            </div>
          </aside>
        </div>
      )}
      {route.kind === "help" && <Help />}
      {creating && (
        <NewTask
          board={board}
          onClose={() => setCreating(false)}
          onCreated={(identifier, agent) => {
            setCreating(false);
            toast(agent ? `Added ${identifier} · ${agent} is on it` : `Added ${identifier} to Triage`);
            if (mobile) setTab("triage"), setView("board");
            void refresh(true);
          }}
          toast={toast}
        />
      )}
      {route.kind === "phone" && <PhonePanel onClose={() => go("#/")} />}
      {route.kind === "cli" && <CliApprovePanel code={route.code} onClose={() => go("#/")} />}

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            <span>{t.text}</span>
            {t.action && (
              <button
                onClick={() => {
                  t.action!.run();
                  setToasts((x) => x.filter((y) => y.id !== t.id));
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

interface ColumnProps {
  bucket: Bucket;
  cards: Card[];
  total: number;
  board: Board;
  selected: string | null;
  dragDisabled: boolean;
  onOpen: (c: Card) => void;
  onDone: (c: Card) => void;
  onMove: (c: Card, b: Bucket) => void;
  onSnooze: (c: Card, date: string) => void;
  onMerge: (c: Card, into: Card) => void;
  mergeTargets: Card[];
  onAdd: (title: string) => Promise<void>;
  addRef?: React.RefObject<HTMLInputElement | null>;
  timezone: string;
}

function Column({ bucket, cards, total, board, selected, dragDisabled, onOpen, onDone, onMove, onSnooze, onMerge, mergeTargets, onAdd, addRef, timezone }: ColumnProps) {
  const { setNodeRef, isOver } = useDroppable({ id: bucket });
  const [adding, setAdding] = useState(bucket === "triage");
  const [title, setTitle] = useState("");
  const hint = HINTS[bucket];
  async function submit() {
    const t = title.trim();
    if (!t) return;
    setTitle("");
    await onAdd(t);
  }
  return (
    <section className={`column column-${bucket}${isOver ? " over" : ""}${bucket === "triage" && total ? " has-items" : ""}`}>
      <header className="col-head">
        <h2>{BUCKET_NAMES[bucket]}</h2>
        <span className="count">{total}</span>
        <span className="hint">{hint}</span>
        <span className="spacer" />
        {bucket !== "triage" && (
          <button className="icon-btn subtle" title={`Add to ${BUCKET_NAMES[bucket]}`} aria-label={`Add to ${BUCKET_NAMES[bucket]}`} onClick={() => setAdding(!adding)}>
            <PlusIcon />
          </button>
        )}
      </header>
      {adding && (
        <form
          className="quick-add"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <input
            ref={addRef}
            value={title}
            placeholder={bucket === "triage" ? "Add a task…  c" : `Add to ${BUCKET_NAMES[bucket]}…`}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setTitle("");
                (e.target as HTMLInputElement).blur();
                if (bucket !== "triage") setAdding(false);
              }
            }}
          />
        </form>
      )}
      <div className="col-body" ref={setNodeRef}>
        <SortableContext id={bucket} items={cards.map((c) => c.id)} strategy={verticalListSortingStrategy}>
          {cards.map((c) => (
            <SortableCard
              key={c.id}
              card={c}
              assignees={board.assignees}
              selected={c.id === selected}
              disabled={dragDisabled}
              onOpen={onOpen}
              onDone={onDone}
              onMove={onMove}
              onSnooze={onSnooze}
              onMerge={onMerge}
              targets={mergeTargets}
              timezone={timezone}
              current={bucket}
            />
          ))}
        </SortableContext>
        {!cards.length && <p className="empty">{total ? "No matches." : bucket === "triage" ? "All sorted." : "Nothing here."}</p>}
      </div>
    </section>
  );
}

function Help() {
  const rows: [string, string][] = [
    ["j / k  ↓ ↑", "Select next / previous"],
    ["h / l  ← →", "Previous / next column"],
    ["Enter", "Open task"],
    ["e", "Done"],
    ["1 – 4", "Move to Triage, In Progress, Later, Backlog"],
    ["m", "Merge into another task"],
    ["J / K  ⇧↓ ⇧↑", "Move down / up in the column"],
    ["c", "New task, for you or someone in the crew (lands in Triage)"],
    ["/", "Search"],
    ["b", "Today's brief"],
    ["d", "Board: show recently done"],
    ["r", "Board: show recurring tasks"],
    ["s", "Board: show snoozed tasks"],
    ["a", "Crew: who is working on what"],
    ["⌘↵", "Send reply / save description"],
    ["Esc", "Close"],
  ];
  return (
    <div className="drawer-backdrop center" onPointerDown={(e) => e.target === e.currentTarget && go("#/")}>
      <div className="help" role="dialog" aria-label="Keyboard shortcuts">
        <h2>Keyboard</h2>
        <dl>
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>
                <kbd>{k}</kbd>
              </dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <p className="muted small">Drag cards to rank them; nothing moves on its own. Snooze a task to put it away until a date: it comes back on top of In Progress. Open a task to make it repeat.</p>
      </div>
    </div>
  );
}

/**
 * A new task (D-45): just a todo for you, or someone from the crew starts on it with your
 * instructions. Either way it's your task, in Triage.
 */
function NewTask({ board, onClose, onCreated, toast }: { board: Board; onClose: () => void; onCreated: (identifier: string, agent?: string) => void; toast: (text: string) => void }) {
  const [title, setTitle] = useState("");
  const [pick, setPick] = useState<string | null>(null);
  const [executor, setExecutor] = useState<Executor>({});
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const crew = board.assignees.filter((a) => a.kind !== "me");
  const agent = crew.find((a) => a.key === pick);
  const name = agent ? (agent.persona?.name ?? agent.name) : undefined;
  async function create() {
    const t = title.trim();
    if (!t || busy) return;
    setBusy(true);
    try {
      const task = await api.create(t, "triage");
      if (agent) await api.addAgent(task.id, agent.key, text.trim() || t, executor);
      onCreated(task.identifier, name);
    } catch (e) {
      toast(`Couldn't add: ${(e as Error).message}`);
      setBusy(false);
    }
  }
  return (
    <div className="drawer-backdrop center" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className="new-task"
        role="dialog"
        aria-label="New task"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <h2>New task</h2>
        <input className="new-title" autoFocus value={title} placeholder="What needs doing?" onChange={(e) => setTitle(e.target.value)} />
        <CrewPicker crew={crew} pick={pick} setPick={(k) => (setPick(k), setExecutor({}))} me />
        {agent && <ExecutorPicker assignee={agent} value={executor} onChange={setExecutor} />}
        {agent && (
          <textarea
            value={text}
            placeholder={`Instructions for ${name}: links, repositories, what to report back. Leave empty to use the title.`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.preventDefault(), void create();
            }}
          />
        )}
        <div className="row-end">
          <span className="muted small new-where">Lands in Triage</span>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!title.trim() || busy}>
            {agent ? `Create and start ${name}` : "Create"}
          </button>
        </div>
      </form>
    </div>
  );
}
